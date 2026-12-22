const crypto = require('crypto');
const { Wallet, WalletTransactions } = require('../models');
const { withTransaction } = require('./rollback');
const { toKobo, fromKobo, addKobo } = require('./money');
const { recoverHostDebt, settleHostDebtNow } = require('./hostDebt');

const ACCOUNT_PREFIX = 'RentULO-';

class InsufficientBalanceError extends Error {
  constructor(message = 'Insufficient wallet balance. Please top up your wallet to continue.') {
    super(message);
    this.name = 'InsufficientBalanceError';
    this.code = 'INSUFFICIENT_BALANCE';
  }
}

function randomFiveDigits() {
  return Math.floor(10000 + Math.random() * 90000).toString();
}

/**
 * Keeps generating "RentULO-XXXXX" numbers and checking the wallets table
 * until one is found that isn't already taken.
 */
async function generateUniqueAccountNumber(transaction) {
  let accountNumber;
  let existing;
  do {
    accountNumber = `${ACCOUNT_PREFIX}${randomFiveDigits()}`;
    existing = await Wallet.findOne({ where: { accountNumber }, transaction });
  } while (existing);
  return accountNumber;
}

/**
 * Creates a wallet for a newly created/verified user with a guaranteed-unique
 * account number. Meant to be called inside the same transaction as the
 * user's creation.
 */
async function createWalletForUser(user, transaction) {
  const accountNumber = await generateUniqueAccountNumber(transaction);
  return Wallet.create({
    user_id: user.id,
    accountName: user.full_name,
    accountNumber,
    balance: 0,
    status: 'ACTIVE',
  }, { transaction });
}

/**
 * Applies a kobo delta to a wallet's naira balance and saves it.
 *
 * The read and the write both go through the kobo helpers, and the delta stays
 * in the kobo domain end to end, so the stored DECIMAL naira value and the
 * integer kobo arithmetic never get mixed up. A debit that would drive the
 * balance below zero throws instead of writing, which aborts the surrounding
 * transaction rather than persisting an impossible balance.
 */
async function applyKoboDelta(wallet, deltaKobo, transaction) {
  const nextKobo = addKobo(toKobo(wallet.balance), deltaKobo);
  if (nextKobo < 0) {
    throw new InsufficientBalanceError();
  }
  wallet.balance = fromKobo(nextKobo);
  await wallet.save({ transaction });
  return nextKobo;
}

/**
 * Debits a payer's wallet for a marketplace payment (lock fee, rent, or
 * inspection fee) and splits it between the landlord and the platform.
 * `commissionPercent` is the % the platform keeps of `commissionBaseAmount`
 * (which defaults to `amount`) — the rest of `amount` goes to the landlord's
 * wallet. Passing a smaller `commissionBaseAmount` lets a split apply to a
 * specific fee only (e.g. `PLATFORM_RENT_COMMISSION_PERCENT` on the broker /
 * agent fee `brokeFee`, leaving the basic rent untouched).
 * Throws InsufficientBalanceError if the payer can't afford it; nothing is
 * debited in that case.
 *
 * If the landlord has no wallet (or theirs is inactive), their share simply
 * isn't credited to anyone — it's logged, not blocking, rather than failing
 * the payer's payment over an unrelated account problem.
 *
 * `applyEffects(t)`, if given, runs inside the SAME database transaction as
 * the charge, right before it commits — e.g. marking a house locked, a
 * rental rented, or creating the inspection row. If it throws, the whole
 * transaction (charge included) rolls back, so a caller can never end up
 * charged with nothing to show for it.
 *
 * `meta` is merged into the ledger rows' meta (e.g. { rental_id }).
 *
 * `commissionPercent` comes from .env for lock / rent / inspection fees.
 * For rent, it is applied to `brokeFee` (the agent fee) rather than the
 * basic rent; renewals have no agent fee, so no commission is taken.
 * Shortlet bookings don't split here at all: they pass no landlord, so the
 * platform holds the full amount, and the host is paid later by
 * utils/shortletSettlement.js using the admin-set per-landlord commission.
 */
async function chargeMarketplacePayment({ payerUserId, landlordUserId, amount, commissionPercent, commissionBaseAmount, type, narration, meta, applyEffects }) {
  const amountKobo = toKobo(amount);
  // Non-numeric input parses to NaN, and `NaN <= 0` is false — so the sign
  // check alone would let it through and only fail later, deeper in. Reject it
  // here so callers get a validation error rather than a 500.
  if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
    throw new Error('A valid amount is required');
  }
  const rawPct = Number(commissionPercent);
  const pct = Number.isFinite(rawPct) ? Math.min(100, Math.max(0, rawPct)) : 0;
  // The base the commission % is calculated on. Defaults to the full charged
  // amount for lock / inspection fees, and can be narrowed to a single fee
  // (the broker fee) for rent. Never larger than what the payer was charged.
  const baseKobo = commissionBaseAmount === undefined
    ? amountKobo
    : Math.min(Math.max(toKobo(commissionBaseAmount) || 0, 0), amountKobo);

  // Anything the payer owes from a past refund is taken first — committed on
  // its own, so it stands even if this payment then fails.
  await settleHostDebtNow(payerUserId);

  return withTransaction(async (t) => {
    // Lock payer & landlord wallets in a fixed order (by user id) so two
    // marketplace payments crossing the same pair of users can't deadlock.
    const userIds = [...new Set([payerUserId, landlordUserId].filter(Boolean))].sort();
    const walletsByUser = {};
    for (const uid of userIds) {
      walletsByUser[uid] = await Wallet.findOne({ where: { user_id: uid }, transaction: t, lock: t.LOCK.UPDATE });
    }

    const payerWallet = walletsByUser[payerUserId];
    if (!payerWallet) {
      const err = new Error('Wallet not found');
      err.code = 'WALLET_NOT_FOUND';
      throw err;
    }
    if (payerWallet.status !== 'ACTIVE') {
      const err = new Error('Wallet is not active');
      err.code = 'WALLET_INACTIVE';
      throw err;
    }
    // Anything the payer owes from a past refund comes out first.
    await recoverHostDebt(payerUserId, payerWallet, t);
    if (toKobo(payerWallet.balance) < amountKobo) {
      throw new InsufficientBalanceError();
    }

    const landlordWallet = landlordUserId ? walletsByUser[landlordUserId] : null;
    const landlordIsPayable = !!landlordWallet && landlordWallet.status === 'ACTIVE' && landlordUserId !== payerUserId;
    // Exact kobo: the platform keeps `pct`% of the commission base (rounded to
    // a kobo), and the landlord gets everything else, so the split parts always
    // sum to the charged amount. With no payable landlord, the platform holds
    // the full amount as before.
    const platformKobo = landlordIsPayable
      ? Math.min(amountKobo, Math.round(baseKobo * pct / 100))
      : amountKobo;
    const shareKobo = amountKobo - platformKobo;

    await applyKoboDelta(payerWallet, -amountKobo, t);

    if (landlordIsPayable && shareKobo > 0) {
      await applyKoboDelta(landlordWallet, shareKobo, t);
    }

    // Caller-supplied `meta` (e.g. { rental_id }) is stored on both ledger rows
    // so the payment can be traced back to what it paid for.
    const splitMeta = { ...(meta || {}), commissionPercent: pct, commissionBase: baseKobo / 100, landlordShare: shareKobo / 100, platformShare: platformKobo / 100 };

    await WalletTransactions.create({
      wallet_id: payerWallet.id,
      user_id: payerUserId,
      tx_ref: `RENTULO-${type.replace(/\s+/g, '').toUpperCase()}-${crypto.randomUUID()}`,
      type,
      role: 'payer',
      amount: fromKobo(amountKobo),
      status: 'success',
      narration,
      from_account_number: payerWallet.accountNumber,
      from_account_name: payerWallet.accountName,
      to_account_number: landlordIsPayable ? landlordWallet.accountNumber : null,
      to_account_name: landlordIsPayable ? landlordWallet.accountName : null,
      meta: splitMeta,
    }, { transaction: t });

    if (landlordIsPayable && shareKobo > 0) {
      await WalletTransactions.create({
        wallet_id: landlordWallet.id,
        user_id: landlordUserId,
        tx_ref: `RENTULO-${type.replace(/\s+/g, '').toUpperCase()}-${crypto.randomUUID()}`,
        type,
        role: 'landlord',
        amount: fromKobo(shareKobo),
        status: 'success',
        narration: `${narration} (received)`,
        from_account_number: payerWallet.accountNumber,
        from_account_name: payerWallet.accountName,
        to_account_number: landlordWallet.accountNumber,
        to_account_name: landlordWallet.accountName,
        meta: splitMeta,
      }, { transaction: t });
    }

    // New income pays off anything the landlord owes from a past refund.
    if (landlordIsPayable && shareKobo > 0) {
      await recoverHostDebt(landlordUserId, landlordWallet, t);
    }

    const effects = typeof applyEffects === 'function' ? await applyEffects(t) : undefined;

    return {
      payerBalance: payerWallet.balance,
      landlordBalance: landlordIsPayable ? landlordWallet.balance : null,
      landlordShare: shareKobo / 100,
      platformShare: platformKobo / 100,
      amount: amountKobo / 100,
      effects,
    };
  }, { context: 'chargeMarketplacePayment', payerUserId, landlordUserId, type, amount: fromKobo(amountKobo) });
}

module.exports = { generateUniqueAccountNumber, createWalletForUser, chargeMarketplacePayment, applyKoboDelta, InsufficientBalanceError };
