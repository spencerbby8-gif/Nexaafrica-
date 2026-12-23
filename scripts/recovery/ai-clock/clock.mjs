// Trigger only. Never grants authority over job IDs or budgets.
export default {
  async scheduled({ scheduledTime, cron }, { PILOT, UNTIL, TICKETS }) {
    const remaining = Number(UNTIL) - scheduledTime;
    if (
      cron !== "* * * * *" ||
      !/^[a-f0-9-]{36}$/.test(PILOT) ||
      !(remaining > 0 && remaining <= 900000)
    )
      return;
    await TICKETS.put(
      `recovery/ai-clock/${PILOT}.json`,
      JSON.stringify({ pilot: PILOT, scheduledTime, cron }),
      {
        onlyIf: { etagDoesNotMatch: "*" },
      },
    );
  },
};
