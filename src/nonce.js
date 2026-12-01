export async function createNonce(env, walletAddress) {
  const nonce = crypto.randomUUID();

  await env.DB.prepare(
    "INSERT INTO nonces (nonce, wallet_address, created_at) VALUES (?, ?, ?)"
  )
    .bind(
      nonce,
      walletAddress.toLowerCase(),
      Math.floor(Date.now() / 1000)
    )
    .run();

  return nonce;
}
