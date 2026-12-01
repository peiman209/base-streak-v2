
import { verifyMessage } from "ethers";

export async function verifyWallet(
  env,
  walletAddress,
  nonce,
  signature
) {
  try {
    if (
      typeof walletAddress !== "string" ||
      !/^0x[a-fA-F0-9]{40}$/.test(walletAddress)
    ) {
      return { success: false, error: "Invalid wallet address" };
    }

    if (
      typeof nonce !== "string" ||
      typeof signature !== "string"
    ) {
      return { success: false, error: "Invalid verification data" };
    }

    // Find the stored nonce
    const record = await env.DB.prepare(
      "SELECT nonce, wallet_address, created_at FROM nonces WHERE nonce = ?"
    )
      .bind(nonce)
      .first();

    if (!record) {
      return { success: false, error: "Nonce not found or already used" };
    }

    // Check wallet ownership
    if (
      record.wallet_address.toLowerCase() !==
      walletAddress.toLowerCase()
    ) {
      return { success: false, error: "Wallet address mismatch" };
    }

    // Nonce expires after 5 minutes
    const now = Math.floor(Date.now() / 1000);

    if (now - record.created_at > 300 || now < record.created_at) {
      await env.DB.prepare(
        "DELETE FROM nonces WHERE nonce = ?"
      ).bind(nonce).run();

      return { success: false, error: "Nonce expired" };
    }

    // Recover the wallet address from the signature
    const recoveredAddress = verifyMessage(nonce, signature);

    if (
      recoveredAddress.toLowerCase() !==
      walletAddress.toLowerCase()
    ) {
      return { success: false, error: "Invalid signature" };
    }

    // Consume nonce so it cannot be reused
    const result = await env.DB.prepare(
      "DELETE FROM nonces WHERE nonce = ? AND wallet_address = ?"
    )
      .bind(nonce, walletAddress.toLowerCase())
      .run();

    if (result.meta.changes !== 1) {
      return { success: false, error: "Nonce already used" };
    }

    return { success: true };

  } catch (error) {
    return {
      success: false,
      error: "Signature verification failed"
    };
  }
}
