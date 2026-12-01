export default {
  async fetch(request, env) {
    return new Response(
      JSON.stringify({
        name: "BASE STREAK",
        status: "online",
        message: "Welcome to Base Streak!"
      }),
      {
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  }
};
