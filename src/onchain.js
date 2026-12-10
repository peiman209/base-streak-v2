import {
  JsonRpcProvider,
  Contract,
  Interface
} from "ethers";

import {
  CONTRACT_ADDRESS,
  CONTRACT_ABI
} from "./contract.js";

export async function verifyAndSyncCheckin(
  env,
  walletAddress,
  txHash
) {
  if (!env.BASE_RPC_URL) {
    throw new Error("BASE_RPC_URL is not configured");
  }

  if (!/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
    throw new Error("Invalid transaction hash");
  }

  const wallet = walletAddress.toLowerCase();

  const provider = new JsonRpcProvider(
    env.BASE_RPC_URL,
    8453
  );

  const contract = new Contract(
    CONTRACT_ADDRESS,
    CONTRACT_ABI,
    provider
  );

  const contractInterface = new Interface(CONTRACT_ABI);

  const tx = await provider.getTransaction(txHash);

  if (!tx) {
    throw new Error("Transaction not found");
  }

  const receipt = await provider.getTransactionReceipt(txHash);

  if (!receipt || receipt.status !== 1) {
    throw new Error("Transaction failed or not confirmed");
  }

  if (
    !tx.to ||
    tx.to.toLowerCase() !== CONTRACT_ADDRESS.toLowerCase()
  ) {
    throw new Error("Invalid contract address");
  }

  if (tx.from.toLowerCase() !== wallet) {
    throw new Error("Transaction wallet mismatch");
  }

  const expectedData =
    contractInterface.encodeFunctionData("checkin");

  if (tx.data.toLowerCase() !== expectedData.toLowerCase()) {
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
      // Ignore logs that do not match this ABI.
    }
  }

  if (!checkinEvent) {
    throw new Error("Check-in event not found");
  }

  const eventDay = Number(checkinEvent.args.day);

  const user = await contract.getUser(walletAddress);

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

  return {
    success: true,
    message: "On-chain check-in verified",
    transactionHash: txHash,
    currentStreak,
    bestStreak,
    totalCheckins,
    checkinDate
  };
}
