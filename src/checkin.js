
export async function dailyCheckin(env, walletAddress) {
  const wallet = walletAddress.toLowerCase();

  const today = new Date().toISOString().slice(0, 10);

  const yesterday = new Date(Date.now() - 86400000)
    .toISOString()
    .slice(0, 10);

  const user = await env.DB.prepare(
    "SELECT * FROM users WHERE wallet_address = ?"
  ).bind(wallet).first();

  if (!user) {
    await env.DB.prepare(
      `INSERT INTO users
       (wallet_address, current_streak, best_streak, total_checkins, last_checkin)
       VALUES (?, 1, 1, 1, ?)`
    ).bind(wallet, today).run();

  } else {
    if (user.last_checkin === today) {
      return {
        success: false,
        error: "Already checked in today"
      };
    }

    const newStreak =
      user.last_checkin === yesterday
        ? user.current_streak + 1
        : 1;

    const bestStreak = Math.max(
      user.best_streak,
      newStreak
    );

    await env.DB.prepare(
      `UPDATE users
       SET current_streak = ?,
           best_streak = ?,
           total_checkins = total_checkins + 1,
           last_checkin = ?
       WHERE wallet_address = ?`
    ).bind(
      newStreak,
      bestStreak,
      today,
      wallet
    ).run();
  }

  await env.DB.prepare(
    `INSERT INTO checkins (wallet_address, checkin_date)
     VALUES (?, ?)`
  ).bind(wallet, today).run();

  return {
    success: true,
    message: "Daily check-in completed",
    date: today
  };
}
