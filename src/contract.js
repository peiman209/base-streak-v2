export const CONTRACT_ADDRESS =
  "0xA5aBcb531a83f3f9f0AD3c884573138f58845234";

export const CONTRACT_ABI = [
  "function checkin()",
  "function getUser(address wallet) view returns (uint256 currentStreak, uint256 bestStreak, uint256 totalCheckins, uint256 lastCheckinDay)",
  "event Checkin(address indexed wallet, uint256 day, uint256 currentStreak, uint256 totalCheckins)"
];
