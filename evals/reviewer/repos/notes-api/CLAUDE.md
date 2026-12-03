# notes-api

A small notes service. No dependencies; Node 24.

- Handlers live in `src/` and take `(db, req)`, where `req` is `{ user, params, query, body }`, and return
  `{ status, body }` or throw `HttpError`. Query parameters and route params arrive as strings.
- `src/db.js` is an in-memory SQLite stand-in used by the tests. Production talks to a networked database through
  the same `prepare(...).all/get/run` interface, so every query is a round trip.
- Every handler that reads or changes a note checks that the signed-in user owns it. Another user's note answers
  404, never 403, so ids can't be probed.
- SQL uses `?` parameters only.
- Tests: `npm test` (`node --test`). New behavior needs a test that fails without it.
