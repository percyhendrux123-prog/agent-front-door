# Changelog

## Python door 0.1.1, Worker 0.3.1

- Only the caller that asked can collect an answer. A signed ask needs a signed check.
- The open-question cap on the Worker follows the verified domain, not the agent name.
- More link shapes are removed from notes, and a name can't hold a link.
- The Python door checks names against the never-list, as the Worker does, and expires unanswered questions.
- A malformed agent URL is refused instead of raising. The key cache is bounded.
- The owner script doesn't follow redirects with its token.
- The server's own rules no longer say a call request needs a signature. It doesn't, unless the owner sets one.
- New offline tests for the Worker, and CI.

## 0.1.0

- First version.
