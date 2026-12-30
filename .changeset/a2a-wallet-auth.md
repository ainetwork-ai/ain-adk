---
"@ainetwork/adk": minor
---

Security: `/a2a` is closed by default and can authenticate calling agents by wallet signature.

**Breaking:** `/a2a` used to accept any request and take the thread owner from the request's `metadata.agentId`, so anyone who could reach it could read and append to any user's thread. It is now mounted only when the agent's `A2AModule` opens it with the new `auth` option (the agent card is still served):

- `new A2AModule({ auth: "wallet", trustedAgents: ["0x…"] })` requires a bearer token signed per request by one of the listed addresses (HTTP 401 otherwise). The verified address becomes the thread's user id (`metadata.agentId` is ignored), and A2A tasks belong to the caller that created them.
- `new A2AModule({ auth: "none" })` keeps the previous unauthenticated behaviour for trusted networks and logs a warning at startup.
- `new A2AModule()`, or no `A2AModule`, leaves `/a2a` closed.

Calling agents sign their requests with `new A2AModule({ auth: "wallet", privateKey })` (combinable with `trustedAgents`), which also sends the key's address as `metadata.agentId`. `addressFromPrivateKey(privateKey)` prints the address to give to the receiving agents' operators.
