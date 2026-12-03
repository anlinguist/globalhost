# textkit

Text and list helpers shared by the web app, the CSV importer and the invoicing job. No dependencies; Node 24.

- One module per helper in `src/`; every export is used by at least one product, so a changed signature is a
  breaking change for its callers (search the repo for them).
- The importer runs these helpers on whole uploads (100k+ rows, multi-megabyte text), so keep them linear.
- Tests: `npm test` (`node --test`). New behavior needs a test that fails without it.
