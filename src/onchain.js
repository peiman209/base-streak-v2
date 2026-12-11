
import {
  JsonRpcProvider,
  Contract,
  Interface
} from "ethers";

import {
  CONTRACT_ADDRESS,
  CONTRACT_ABI
} from "./contract.js";

const delay = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function getErrorText(error) {
  try {
    return JSON.stringify(error);
  } catch {
    return String(error?.message || error);
  }
}

function isTemporaryRpcError(error) {
  const message = getErrorText(error).toLowerCase();

  return (
    message.includes("-32007") ||
    message.includes("429") ||
    message.includes("25/second request limit") ||
    message.includes("exceeded maximum retry limit") ||
    message.includes("server escalated") ||
    message.includes("timeout") ||
    message.includes("network error") ||
    message.includes("temporarily unavailable") ||
    message.includes("missing response")
  );
}

async function rpcWithRetry(operation) {
  const delays = [1000, 2000, 4000, 6000];

  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (
        !isTemporaryRpcError(error) ||
        attempt >= delays.length
      ) {
        throw error;
      }

      await delay(delays[attempt]);
    }
  }
}

async function markPending(env, txHash, wallet) {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO pending_checkins (
      tx_hash,
      wallet_address,
      status
    )
    VALUES (?, ?, 'pending')
  `).bind(txHash, wallet).run();

  const existing = await env.DB.prepare(`
    SELECT wallet_address, status
    FROM pending_checkins
    WHERE tx_hash = ?
  `).bind(txHash).first();

  if (
    !existing ||
    existing.wallet_address.toLowerCase() !== wallet
  ) {
    throw new Error(
      "Transaction is already associated with another wallet"
    );
  }

  return existing;
}

async function updatePendingStatus(
  env,
  txHash,
  status
) {
  await env.DB.prepare(`
    UPDATE pending_checkins
    SET status = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE tx_hash = ?
  `).bind(status, txHash).run();
}

export async function verifyAndSyncCheckin(
  env,
  walletAddress,
  txHash
) {
  if (!env.BASE_RPC_URL) {
    throw new Error("BASE_RPC_URL is not configured");
  }

  if (
    typeof txHash !== "string" ||
    !/^0x[a-fA-F0-9]{64}$/.test(txHash)
  ) {
    throw new Error("Invalid transaction hash");
  }

  const wallet = walletAddress.toLowerCase();
  const normalizedHash = txHash.toLowerCase();

  const existing = await markPending(
    env,
    normalizedHash,
    wallet
  );

  if (existing.status === "completed") {
    return {
      success: true,
      pending: false,
      message: "This transaction was already synchronized",
      transactionHash: normalizedHash
    };
  }

  if (existing.status === "failed") {
    return {
      success: false,
      pending: false,
      message: "This transaction was previously marked as failed",
      transactionHash: normalizedHash
    };
  }

  const provider = new JsonRpcProvider(
    env.BASE_RPC_URL,
    { name: "base", chainId: 8453 },
    { staticNetwork: true }
  );

  const contract = new Contract(
    CONTRACT_ADDRESS,
    CONTRACT_ABI,
    provider
  );

  const contractInterface = new Interface(CONTRACT_ABI);

  try {
    const tx = await rpcWithRetry(() =>
      provider.getTransaction(normalizedHash)
    );

    if (!tx) {
      return {
        success: false,
        pending: true,
        transactionHash: normalizedHash,
        message: "Waiting for transaction to become available."
      };
    }

    const receipt = await rpcWithRetry(() =>
      provider.getTransactionReceipt(normalizedHash)
    );

    if (!receipt) {
      return {
        success: false,
        pending: true,
        transactionHash: normalizedHash,
        message: "Waiting for transaction confirmation."
      };
    }

    if (receipt.status !== 1) {
      await updatePendingStatus(
        env,
        normalizedHash,
        "failed"
      );

      throw new Error("Transaction failed on Base");
    }

    if (
      !tx.to ||
      tx.to.toLowerCase() !== CONTRACT_ADDRESS.toLowerCase()
    ) {
      await updatePendingStatus(
        env,
        normalizedHash,
        "failed"
      );

      throw new Error("Invalid contract address");
    }

    if (tx.from.toLowerCase() !== wallet) {
      await updatePendingStatus(
        env,
        normalizedHash,
        "failed"
      );

      throw new Error("Transaction wallet mismatch");
    }

    const expectedData =
      contractInterface.encodeFunctionData("checkin");

    if (
      tx.data.toLowerCase() !==
      expectedData.toLowerCase()
    ) {
      await updatePendingStatus(
        env,
        normalizedHash,
        "failed"
      );

      throw new Error("Invalid check-in transaction");
    }

    let checkinEvent = null;

    for (const log of receipt.logs) {
      if (
        log.address.toLowerCase() !==
        CONTRACT_ADDRESS.toLowerCase()
      ) {
        continue;
      }

      try {
        const parsed = contractInterface.parseLog(log);

        if (
          parsed &&
          parsed.name === "Checkin" &&
          parsed.args.wallet.toLowerCase() === wallet
        ) {
          checkinEvent = parsed;
          break;
        }
      } catch {
        // Ignore unrelated logs.
      }
    }

    if (!checkinEvent) {
      await updatePendingStatus(
        env,
        normalizedHash,
        "failed"
      );

      throw new Error("Check-in event not found");
    }

    const eventDay = Number(checkinEvent.args.day);

    const user = await rpcWithRetry(() =>
      contract.getUser(wallet)
    );

    const currentStreak = Number(user.currentStreak);
    const bestStreak = Number(user.bestStreak);
    const totalCheckins = Number(user.totalCheckins);
    const lastCheckinDay = Number(user.lastCheckinDay);

    if (eventDay > lastCheckinDay) {
      throw new Error("Invalid check-in event");
    }

    const checkinDate = new Date(
      eventDay * 86400000
    ).toISOString().slice(0, 10);

    const lastCheckinDate = new Date(
      lastCheckinDay * 86400000
    ).toISOString().slice(0, 10);

    await env.DB.prepare(`
      INSERT INTO users (
        wallet_address,
        current_streak,
        best_streak,
        total_checkins,
        last_checkin
      )
      VALUES (?, ?, ?, ?, ?)

      ON CONFLICT(wallet_address) DO UPDATE SET
        current_streak = excluded.current_streak,
        best_streak = excluded.best_streak,
        total_checkins = excluded.total_checkins,
        last_checkin = excluded.last_checkin
    `).bind(
      wallet,
      currentStreak,
      bestStreak,
      totalCheckins,
      lastCheckinDate
    ).run();

    await env.DB.prepare(`
      INSERT INTO checkins (wallet_address, checkin_date)
      SELECT ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM checkins
        WHERE wallet_address = ?
        AND checkin_date = ?
      )
    `).bind(
      wallet,
      checkinDate,
      wallet,
      checkinDate
    ).run();

    await updatePendingStatus(
      env,
      normalizedHash,
      "completed"
    );

    return {
      success: true,
      pending: false,
      message: "On-chain check-in verified",
      transactionHash: normalizedHash,
      currentStreak,
      bestStreak,
      totalCheckins,
      checkinDate
    };

  } catch (error) {
    console.error("ONCHAIN_VERIFY_ERROR:", error);

    if (isTemporaryRpcError(error)) {
      return {
        success: false,
        pending: true,
        transactionHash: normalizedHash,
        message: "Transaction saved. Please retry verification later.",
        error: "Base RPC is temporarily unavailable"
      };
    }

    throw error;
  }
}

// Retry up to five pending transactions.
export async function retryPendingCheckins(
  env,
  walletAddress = null
) {
  let query = `
    SELECT tx_hash, wallet_address
    FROM pending_checkins
    WHERE status = 'pending'
  `;

  let statement;

  if (walletAddress) {
    query += ` AND wallet_address = ?`;

    statement = env.DB.prepare(
      query + " ORDER BY created_at ASC LIMIT 5"
    ).bind(walletAddress.toLowerCase());
  } else {
    statement = env.DB.prepare(
      query + " ORDER BY created_at ASC LIMIT 5"
    );
  }

  const result = await statement.all();
  const transactions = result.results || [];

  let completed = 0;
  let pending = 0;
  let failed = 0;

  for (const item of transactions) {
    try {
      const verification = await verifyAndSyncCheckin(
        env,
        item.wallet_address,
        item.tx_hash
      );

      if (
        verification.success &&
        !verification.pending
      ) {
        completed++;
      } else {
        pending++;
      }
    } catch (error) {
      failed++;

      console.error(
        "PENDING_RETRY_ERROR:",
        item.tx_hash,
        error
      );
    }
  }

  return {
    success: true,
    checked: transactions.length,
    completed,
    pending,
    failed
  };
}
