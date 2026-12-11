
import {
  verifyAndSyncCheckin,
  retryPendingCheckins
} from "./onchain.js";

import { createNonce } from "./nonce.js";
import { verifyWallet } from "./verify.js";
import { createSession, verifySession } from "./session.js";

function getSessionToken(request) {
  const cookieHeader = request.headers.get("Cookie") || "";

  const sessionCookie = cookieHeader
    .split(";")
    .map(item => item.trim())
    .find(item => item.startsWith("session="));

  return sessionCookie
    ? sessionCookie.slice("session=".length)
    : null;
}

async function getAuthenticatedWallet(request, env) {
  const token = getSessionToken(request);

  if (!token) {
    return null;
  }

  const walletAddress = await verifySession(env, token);

  return walletAddress
    ? walletAddress.toLowerCase()
    : null;
}

export default {
  // Automatic retry of pending on-chain check-ins
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          const result = await retryPendingCheckins(env);

          console.log(
            "CRON_RETRY_PENDING_RESULT:",
            JSON.stringify(result)
          );
        } catch (error) {
          console.error(
            "CRON_RETRY_PENDING_ERROR:",
            error
          );
        }
      })()
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    // Health check
    if (url.pathname === "/api/health") {
      try {
        const result = await env.DB.prepare(
          "SELECT COUNT(*) AS total FROM users"
        ).first();

        return Response.json({
          status: "online",
          database: "connected",
          users: result.total
        });
      } catch (error) {
        console.error("HEALTH_ERROR:", error);

        return Response.json(
          { error: "Database health check failed" },
          { status: 500 }
        );
      }
    }

    // Create wallet nonce
    if (url.pathname === "/api/nonce") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const body = await request.json();
        const walletAddress = body.walletAddress;

        if (
          typeof walletAddress !== "string" ||
          !/^0x[a-fA-F0-9]{40}$/.test(walletAddress)
        ) {
          return Response.json(
            { error: "Invalid wallet address" },
            { status: 400 }
          );
        }

        const nonce = await createNonce(env, walletAddress);

        return Response.json({
          success: true,
          nonce
        });
      } catch (error) {
        console.error("NONCE_ERROR:", error);

        return Response.json(
          { error: "Nonce creation failed" },
          { status: 500 }
        );
      }
    }

    // Verify wallet and create session
    if (url.pathname === "/api/verify") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const body = await request.json();

        const result = await verifyWallet(
          env,
          body.walletAddress,
          body.nonce,
          body.signature
        );

        if (!result.success) {
          return Response.json(
            {
              success: false,
              error: result.error
            },
            { status: 401 }
          );
        }

        const token = await createSession(
          env,
          body.walletAddress.toLowerCase()
        );

        return Response.json(
          {
            success: true,
            authenticated: true,
            walletAddress: body.walletAddress.toLowerCase()
          },
          {
            headers: {
              "Set-Cookie":
                "session=" + token +
                "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800",
              "Cache-Control": "no-store"
            }
          }
        );
      } catch (error) {
        console.error("VERIFY_ERROR:", error);

        return Response.json(
          { error: "Verification request failed" },
          { status: 500 }
        );
      }
    }

    // Get authenticated user and statistics
    if (url.pathname === "/api/me") {
      if (request.method !== "GET") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const walletAddress = await getAuthenticatedWallet(
          request,
          env
        );

        if (!walletAddress) {
          return Response.json({
            authenticated: false
          });
        }

        const user = await env.DB.prepare(
          `SELECT current_streak, best_streak,
                  total_checkins, last_checkin
           FROM users
           WHERE wallet_address = ?`
        ).bind(walletAddress).first();

        const today = new Date().toISOString().slice(0, 10);

        return Response.json({
          authenticated: true,
          walletAddress,
          currentStreak: user?.current_streak ?? 0,
          bestStreak: user?.best_streak ?? 0,
          totalCheckins: user?.total_checkins ?? 0,
          checkedInToday: user?.last_checkin === today
        }, {
          headers: { "Cache-Control": "no-store" }
        });
      } catch (error) {
        console.error("SESSION_ERROR:", error);

        return Response.json(
          { error: "Session check failed" },
          { status: 500 }
        );
      }
    }

    // Verify on-chain transaction and sync the leaderboard database
    if (url.pathname === "/api/checkin") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const walletAddress = await getAuthenticatedWallet(
          request,
          env
        );

        if (!walletAddress) {
          return Response.json(
            { error: "Authentication required or session expired" },
            { status: 401 }
          );
        }

        const body = await request.json();

        if (!body || typeof body.txHash !== "string") {
          return Response.json(
            { error: "Transaction hash is required" },
            { status: 400 }
          );
        }

        const result = await verifyAndSyncCheckin(
          env,
          walletAddress,
          body.txHash
        );

        return Response.json(result, {
          status: 200,
          headers: { "Cache-Control": "no-store" }
        });
      } catch (error) {
        console.error("CHECKIN_ERROR:", error);

        return Response.json(
          { error: error.message || "Check-in verification failed" },
          {
            status: 400,
            headers: { "Cache-Control": "no-store" }
          }
        );
      }
    }

    // Retry pending check-ins belonging only to the authenticated wallet
    if (url.pathname === "/api/retry-pending") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const walletAddress = await getAuthenticatedWallet(
          request,
          env
        );

        if (!walletAddress) {
          return Response.json(
            { error: "Authentication required or session expired" },
            { status: 401 }
          );
        }

        const result = await retryPendingCheckins(
          env,
          walletAddress
        );

        return Response.json(result, {
          status: 200,
          headers: { "Cache-Control": "no-store" }
        });
      } catch (error) {
        console.error("RETRY_PENDING_ERROR:", error);

        return Response.json(
          { error: "Could not retry pending transactions" },
          {
            status: 500,
            headers: { "Cache-Control": "no-store" }
          }
        );
      }
    }

    // Public Leaderboard API
    if (url.pathname === "/api/leaderboard") {
      if (request.method !== "GET") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const result = await env.DB.prepare(`
          SELECT
            wallet_address,
            current_streak,
            best_streak,
            total_checkins,
            ROW_NUMBER() OVER (
              ORDER BY
                best_streak DESC,
                total_checkins DESC,
                wallet_address ASC
            ) AS rank
          FROM users
          ORDER BY
            best_streak DESC,
            total_checkins DESC,
            wallet_address ASC
          LIMIT 20
        `).all();

        let myRank = null;

        const token = getSessionToken(request);

        if (token) {
          const wallet = await verifySession(env, token);

          if (wallet) {
            const mine = await env.DB.prepare(`
              SELECT rank
              FROM (
                SELECT
                  wallet_address,
                  ROW_NUMBER() OVER (
                    ORDER BY
                      best_streak DESC,
                      total_checkins DESC,
                      wallet_address ASC
                  ) AS rank
                FROM users
              )
              WHERE wallet_address = ?
            `).bind(wallet.toLowerCase()).first();

            myRank = mine?.rank ?? null;
          }
        }

        return Response.json({
          success: true,
          leaderboard: result.results,
          myRank
        }, {
          headers: { "Cache-Control": "no-store" }
        });

      } catch (error) {
        console.error("LEADERBOARD_ERROR:", error);

        return Response.json(
          { error: "Could not load leaderboard" },
          { status: 500 }
        );
      }
    }

    // Main website
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">

<title>Base Streak</title>

<style>
*{box-sizing:border-box}

body{
  margin:0;
  background:#080b12;
  color:#f5f7fb;
  font-family:Arial,sans-serif
}

.container{
  max-width:900px;
  margin:auto;
  padding:28px 20px
}

nav{
  display:flex;
  justify-content:space-between;
  align-items:center;
  margin-bottom:75px
}

.logo{
  font-size:21px;
  font-weight:800;
  letter-spacing:1px
}

.logo span,h1 span{
  color:#5288ff
}

button{
  border:0;
  cursor:pointer;
  font-weight:700
}

button:disabled{
  opacity:.55;
  cursor:not-allowed
}

.connect{
  background:#2865e9;
  color:white;
  padding:13px 19px;
  border-radius:12px
}

.hero{
  text-align:center;
  margin-bottom:38px
}

.tag{
  color:#6e9aff;
  font-size:12px;
  letter-spacing:3px;
  font-weight:bold
}

h1{
  font-size:48px;
  margin:17px 0
}

.subtitle{
  color:#929bad;
  line-height:1.7
}

.panel{
  background:#111827;
  border:1px solid #202b40;
  border-radius:20px;
  padding:27px;
  margin:20px 0
}

.panel-title{
  color:#9ba8bd;
  font-size:13px;
  letter-spacing:1px
}

.streak{
  text-align:center;
  padding:35px 20px
}

.flame{
  font-size:48px;
  margin:15px
}

.days{
  font-size:58px;
  font-weight:800
}

.days small{
  font-size:17px;
  color:#aab4c5
}

.checkin{
  display:block;
  width:100%;
  padding:17px;
  border-radius:12px;
  background:#2865e9;
  color:white;
  font-size:16px;
  margin-top:25px
}

.stats{
  display:grid;
  grid-template-columns:repeat(3,1fr);
  gap:14px
}

.stat{
  background:#151e2e;
  border-radius:14px;
  padding:20px;
  text-align:center
}

.stat strong{
  display:block;
  font-size:25px;
  margin-bottom:8px
}

.stat span{
  font-size:12px;
  color:#9ba8bd
}

.note{
  text-align:center;
  color:#68758a;
  font-size:12px;
  margin-top:30px
}

.status{
  color:#aab4c5;
  font-size:13px;
  margin-top:12px;
  min-height:18px
}

.rank-box{
  background:#151e2e;
  padding:14px;
  border-radius:12px;
  margin-top:18px;
  color:#9ba8bd;
  font-size:13px;
  text-align:center
}

.table-wrap{
  overflow-x:auto;
  margin-top:18px
}

table{
  width:100%;
  border-collapse:collapse;
  min-width:440px
}

th,td{
  padding:15px 10px;
  text-align:left;
  border-bottom:1px solid #263248;
  font-size:13px
}

th{
  color:#8796ad;
  font-size:11px;
  letter-spacing:1px
}

td{
  color:#e4eaf5
}

.wallet{
  color:#83aaff;
  font-family:monospace
}

.empty{
  text-align:center;
  color:#8796ad;
  padding:25px
}

@media(max-width:600px){
  h1{font-size:36px}
  .stats{gap:8px}
  .stat{padding:14px 5px}
  nav{margin-bottom:55px}
}
</style>
</head>

<body>
<div class="container">

<nav>
  <div class="logo">BASE <span>STREAK</span></div>
  <button class="connect" id="connect">Connect Wallet</button>
</nav>

<section class="hero">
  <div class="tag">BASE COMMUNITY CHALLENGE</div>
  <h1>Show up <span>daily.</span></h1>
  <p class="subtitle">
    Build your streak. Stay consistent.<br>
    Be part of the Base community.
  </p>
</section>

<section class="panel streak">
  <div class="panel-title">YOUR CURRENT STREAK</div>
  <div class="flame">🔥</div>

  <div class="days">
    <span id="currentStreak">0</span>
    <small>days</small>
  </div>

  <p class="subtitle" id="description">
    Connect your wallet to get started
  </p>

  <button class="checkin" id="checkin" disabled>
    Connect wallet first
  </button>

  <div class="status" id="status">
    Checking database...
  </div>
</section>

<section class="stats">
  <div class="stat">
    <strong id="statCurrent">0</strong>
    <span>Current Streak</span>
  </div>

  <div class="stat">
    <strong id="statTotal">0</strong>
    <span>Total Check-ins</span>
  </div>

  <div class="stat">
    <strong id="statBest">0</strong>
    <span>Best Streak</span>
  </div>
</section>

<section class="panel">
  <div class="panel-title">🏆 COMMUNITY LEADERBOARD</div>

  <div class="rank-box" id="myRank">
    Connect your wallet to see your rank.
  </div>

  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>RANK</th>
          <th>WALLET</th>
          <th>BEST STREAK</th>
          <th>CHECK-INS</th>
        </tr>
      </thead>

      <tbody id="leaderboardBody">
        <tr>
          <td colspan="4" class="empty">
            Loading leaderboard...
          </td>
        </tr>
      </tbody>
    </table>
  </div>

  <p class="subtitle" id="leaderboardStatus">
    Ranking is based on Best Streak.
  </p>
</section>

<p class="note">
  Built for the Base community · Base Mainnet
</p>

</div>

<script src="https://cdn.jsdelivr.net/npm/ethers@6.15.0/dist/ethers.umd.min.js"></script>
<script>
const connectButton = document.getElementById("connect");
const checkinButton = document.getElementById("checkin");
const statusText = document.getElementById("status");
const description = document.getElementById("description");

const CONTRACT_ADDRESS = "0xA5aBcb531a83f3f9f0AD3c884573138f58845234";

const CONTRACT_ABI = [
  "function checkin()",
  "function getUser(address wallet) view returns (uint256 currentStreak, uint256 bestStreak, uint256 totalCheckins, uint256 lastCheckinDay)",
  "event Checkin(address indexed wallet, uint256 day, uint256 currentStreak, uint256 totalCheckins)"
];

let authenticated = false;
let busy = false;

function showStats(data) {
  document.getElementById("currentStreak").textContent =
    data.currentStreak;

  document.getElementById("statCurrent").textContent =
    data.currentStreak;

  document.getElementById("statTotal").textContent =
    data.totalCheckins;

  document.getElementById("statBest").textContent =
    data.bestStreak;

  if (data.checkedInToday) {
    checkinButton.textContent = "✓ Checked in today";
    checkinButton.disabled = true;
    description.textContent = "Great job! Come back tomorrow.";
  } else {
    checkinButton.textContent = "Daily Check-in";
    checkinButton.disabled = false;
    description.textContent =
      "You're ready for today's check-in.";
  }
}

async function loadSession() {
  const response = await fetch("/api/me", {
    credentials: "same-origin",
    cache: "no-store"
  });

  const data = await response.json();

  if (!data.authenticated) {
    authenticated = false;
    checkinButton.disabled = true;
    checkinButton.textContent = "Connect wallet first";
    description.textContent =
      "Connect your wallet to get started";

    return false;
  }

  authenticated = true;

  connectButton.textContent =
    data.walletAddress.slice(0, 6) +
    "..." +
    data.walletAddress.slice(-4);

  showStats(data);

  return true;
}

async function login() {
  const provider = window.ethereum;

  if (!provider) {
    throw new Error("Please install Rabby or MetaMask.");
  }

  const accounts = await provider.request({
    method: "eth_requestAccounts"
  });

  if (!accounts.length) {
    throw new Error("No wallet account found");
  }

  const address = accounts[0];

  const chainId = await provider.request({
    method: "eth_chainId"
  });

  if (chainId !== "0x2105") {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: "0x2105" }]
    });
  }

  statusText.textContent = "Requesting login message...";

  const nonceResponse = await fetch("/api/nonce", {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      walletAddress: address
    })
  });

  const nonceData = await nonceResponse.json();

  if (!nonceResponse.ok || !nonceData.nonce) {
    throw new Error(
      nonceData.error || "Could not get login nonce"
    );
  }

  statusText.textContent =
    "Please sign the message in your wallet.";

  const signature = await provider.request({
    method: "personal_sign",
    params: [nonceData.nonce, address]
  });

  const verifyResponse = await fetch("/api/verify", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      walletAddress: address,
      nonce: nonceData.nonce,
      signature
    })
  });

  const verifyData = await verifyResponse.json();

  if (!verifyResponse.ok || !verifyData.success) {
    throw new Error(
      verifyData.error || "Wallet verification failed"
    );
  }

  const loaded = await loadSession();

  if (!loaded) {
    throw new Error("Session could not be loaded");
  }

  statusText.textContent =
    "Wallet connected · Base Mainnet";

  await loadLeaderboard();
}

async function loadLeaderboard() {
  const body = document.getElementById("leaderboardBody");
  const rankBox = document.getElementById("myRank");
  const leaderboardStatus =
    document.getElementById("leaderboardStatus");

  try {
    const response = await fetch("/api/leaderboard", {
      credentials: "same-origin",
      cache: "no-store"
    });

    const data = await response.json();

    if (!response.ok || !data.success) {
      throw new Error(
        data.error || "Leaderboard request failed"
      );
    }

    body.replaceChildren();

    if (!data.leaderboard.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");

      cell.colSpan = 4;
      cell.className = "empty";
      cell.textContent = "No users yet. Be the first!";

      row.appendChild(cell);
      body.appendChild(row);
    }

    data.leaderboard.forEach(user => {
      const row = document.createElement("tr");

      const rankCell = document.createElement("td");
      rankCell.textContent = "#" + user.rank;

      const walletCell = document.createElement("td");
      walletCell.className = "wallet";
      walletCell.textContent =
        user.wallet_address.slice(0, 6) +
        "..." +
        user.wallet_address.slice(-4);

      const bestCell = document.createElement("td");
      bestCell.textContent = user.best_streak;

      const totalCell = document.createElement("td");
      totalCell.textContent = user.total_checkins;

      row.append(
        rankCell,
        walletCell,
        bestCell,
        totalCell
      );

      body.appendChild(row);
    });

    rankBox.textContent = data.myRank
      ? "Your current rank: #" + data.myRank
      : authenticated
        ? "Your rank will appear after your first check-in."
        : "Connect your wallet to see your rank.";

    leaderboardStatus.textContent =
      "Showing the top 20 users · Ranked by Best Streak.";

  } catch (error) {
    console.error("LEADERBOARD_ERROR:", error);

    body.replaceChildren();

    const row = document.createElement("tr");
    const cell = document.createElement("td");

    cell.colSpan = 4;
    cell.className = "empty";
    cell.textContent = "Could not load leaderboard.";

    row.appendChild(cell);
    body.appendChild(row);

    leaderboardStatus.textContent =
      "Please try again later.";
  }
}

connectButton.addEventListener("click", async () => {
  if (busy) return;

  busy = true;
  connectButton.disabled = true;

  try {
    await login();
  } catch (error) {
    console.error("LOGIN_ERROR:", error);
    statusText.textContent =
      error.message || "Login failed.";
  } finally {
    busy = false;
    connectButton.disabled = false;
  }
});

checkinButton.addEventListener("click", async () => {
  if (!authenticated || busy) return;

  busy = true;
  checkinButton.disabled = true;

  try {
    if (!window.ethereum) {
      throw new Error("Please install Rabby or MetaMask.");
    }

    const accounts = await window.ethereum.request({
      method: "eth_requestAccounts"
    });

    if (!accounts.length) {
      throw new Error("No wallet account found.");
    }

    const meResponse = await fetch("/api/me", {
      credentials: "same-origin",
      cache: "no-store"
    });

    const me = await meResponse.json();

    if (!meResponse.ok || !me.authenticated) {
      authenticated = false;
      throw new Error("Session expired. Please connect again.");
    }

    if (
      accounts[0].toLowerCase() !==
      me.walletAddress.toLowerCase()
    ) {
      throw new Error("Connected wallet does not match your login.");
    }

    let chainId = await window.ethereum.request({
      method: "eth_chainId"
    });

    if (chainId !== "0x2105") {
      await window.ethereum.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: "0x2105" }]
      });

      chainId = await window.ethereum.request({
        method: "eth_chainId"
      });
    }

    if (chainId !== "0x2105") {
      throw new Error("Please switch your wallet to Base Mainnet.");
    }

    if (!window.ethers) {
      throw new Error("Ethers library could not be loaded. Refresh the page.");
    }

    statusText.textContent = "Preparing on-chain check-in...";

    const browserProvider = new ethers.BrowserProvider(window.ethereum);
    const signer = await browserProvider.getSigner();

    const contract = new ethers.Contract(
      CONTRACT_ADDRESS,
      CONTRACT_ABI,
      signer
    );

    statusText.textContent =
      "Please confirm the transaction in your wallet.";

    const tx = await contract.checkin();

    statusText.textContent =
      "Waiting for Base Mainnet confirmation...";

    const receipt = await tx.wait();

    if (!receipt || receipt.status !== 1) {
      throw new Error("Transaction failed.");
    }

    statusText.textContent =
      "Transaction confirmed. Verifying check-in...";

    const response = await fetch("/api/checkin", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        txHash: tx.hash
      })
    });

    const result = await response.json();

    if (response.status === 401) {
      authenticated = false;
      throw new Error("Session expired. Please connect again.");
    }

    if (!response.ok || !result.success) {
      if (result.pending) {
        statusText.textContent =
          "Transaction confirmed. Verification is pending; try again later.";
        return;
      }

      throw new Error(result.error || result.message || "Check-in verification failed.");
    }

    statusText.textContent = "On-chain check-in successful!";

    await loadSession();
    await loadLeaderboard();

  } catch (error) {
    console.error("CHECKIN_ERROR:", error);

    const message =
      error?.reason ||
      error?.shortMessage ||
      error?.info?.error?.message ||
      error?.message ||
      "Check-in failed.";

    if (
      message.toLowerCase().includes("already checked in today") ||
      message.toLowerCase().includes("execution reverted")
    ) {
      statusText.textContent =
        "You may have already checked in today. Refreshing your stats...";
      await loadSession();
    } else {
      statusText.textContent = message;
    }

    checkinButton.disabled = false;

  } finally {
    busy = false;
  }
});

async function initialize() {
  try {
    const healthResponse = await fetch("/api/health");
    const health = await healthResponse.json();

    statusText.textContent =
      health.database === "connected"
        ? "Database connected · " + health.users + " users"
        : "Database connection failed";

    await loadSession();
    await loadLeaderboard();

  } catch (error) {
    console.error("INIT_ERROR:", error);

    statusText.textContent =
      "Could not connect to the server.";
  }
}

initialize();
</script>

</body>
</html>`;

    return new Response(html, {
      headers: {
        "Content-Type": "text/html;charset=UTF-8",
        "Cache-Control": "no-store"
      }
    });
  }
};
