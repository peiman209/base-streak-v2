
export async function dailyCheckin(env, walletAddress) {
  const wallet = walletAddress.toLowerCase();

  const today = new Date().toISOString().slice(0, 10);

  const yesterday = new Date(Date.now() - 86400000)
    .toISOString()
    .slice(0, 10);

  try {
    const updateUser = env.DB.prepare(
      `INSERT INTO users (
        wallet_address,
        current_streak,
        best_streak,
        total_checkins,
        last_checkin
      )
      VALUES (?, 1, 1, 1, ?)

      ON CONFLICT(wallet_address) DO UPDATE SET
        current_streak = CASE
          WHEN users.last_checkin = ?
          THEN users.current_streak + 1
          ELSE 1
        END,

        best_streak = MAX(
          users.best_streak,
          CASE
            WHEN users.last_checkin = ?
            THEN users.current_streak + 1
            ELSE 1
          END
        ),

        total_checkins = users.total_checkins + 1,
        last_checkin = ?

      WHERE users.last_checkin IS NULL
         OR users.last_checkin != ?`
    ).bind(
      wallet,
      today,
      yesterday,
      yesterday,
      today,
      today
    );

    const insertCheckin = env.DB.prepare(
      `INSERT INTO checkins (wallet_address, checkin_date)
       VALUES (?, ?)`
    ).bind(wallet, today);

    // Both operations execute atomically.
    await env.DB.batch([
      updateUser,
      insertCheckin
    ]);

    return {
      success: true,
      message: "Daily check-in completed",
      date: today
    };

  } catch (error) {
    const existing = await env.DB.prepare(
      `SELECT id FROM checkins
       WHERE wallet_address = ?
       AND checkin_date = ?`
    ).bind(wallet, today).first();

    if (existing) {
      return {
        success: false,
        error: "Already checked in today"
      };
    }

    console.error("DAILY_CHECKIN_ERROR:", error);

    throw error;
  }
}
