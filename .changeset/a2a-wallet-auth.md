---
"@ainetwork/adk": minor
---

Security: `/a2a` is closed by default and can authenticate calling agents by wallet signature.

**Breaking:** `/a2a` used to accept any request and take the thread owner from the request's `metadata.agentId`, so anyone who could reach it could read and append to any user's thread. It is now mounted only when the new `AINAgent` option `a2a` is set (the agent card is still served):

- `a2a: { auth: "wallet", trustedAgents: ["0x…"] }` requires a bearer token signed per request by one of the listed addresses (HTTP 401 otherwise). The verified address becomes the thread's user id (`metadata.agentId` is ignored), and A2A tasks belong to the caller that created them.
- `a2a: { auth: "none" }` keeps the previous unauthenticated behaviour for trusted networks and logs a warning at startup.

Calling agents sign their requests with `new A2AModule({ privateKey })`, which also sends the key's address as `metadata.agentId`; `new A2AModule()` is unchanged. `addressFromPrivateKey(privateKey)` prints the address to give to the receiving agents' operators.
