# Claude response fixtures

Responses the fake Anthropic API (`tests/acceptance/fakes/anthropic`) sends back to `POST /v1/messages`, when a test scripts them by name. See docs/verification.md, section 9.

This folder is a protected path: adding or changing a fixture needs the owner’s approval.

## Format

One JSON file per fixture, named in lowercase letters, digits and dashes. The test script uses the file name without `.json`.

```json
{
  "description": "What this response is, and what it tests.",
  "source": "recorded: https://github.com/…/actions/runs/…",
  "status": 200,
  "headers": { "retry-after": "7" },
  "body": { "…": "the Messages API response, exactly as the API sends it" }
}
```

- **`source`** must say where the fixture came from:
  - `recorded: <workflow run URL>` for a real response;
  - `hand-written: <why it can’t be recorded>` for an edge case that can’t be produced on demand, such as a refusal or an overload.
- **`headers`** is optional. A 429 must carry `retry-after`.
- **`body`** must pass `shape.mjs`’s `checkResponse`. The fake refuses to start if any fixture doesn’t pass, naming the file. The weekly live smoke test checks those same rules against the real API.

The fake replaces a 200 response’s `id` with a fresh one, and its `model` with the model the request asked for. Everything else is sent as written.

## Edge cases

| Fixture | Status | What it is |
|---|---|---|
| `tool-use` | 200 | A forced tool call (a generic template; feature fixtures replace it) |
| `refusal` | 200 | `stop_reason: refusal`, no content |
| `max-tokens` | 200 | Cut off at `max_tokens` partway through text, before any tool call |
| `text-instead-of-tool` | 200 | Plain text, `end_turn`: output the app can’t use |
| `rate-limited` | 429 | `rate_limit_error`, `retry-after: 7` |
| `overloaded` | 529 | `overloaded_error` |
| `server-error` | 500 | `api_error` |
| `invalid-key` | 401 | `authentication_error` |

## Generation output (malformed)

Calls to the generation tool, `record_children` (`tests/acceptance/README.md`, "Generation"), that the app must reject, retry once, and never store. Each one is for a breadth-3 tree. Its text carries the marker `RAWMARK`, so tests can check that none of it is stored or shown to the user. Valid generation output is built inline by `childrenAnswer()` in `tests/acceptance/support/generation.ts`, with exactly the number of children each test asks for.

| Fixture | What is wrong |
|---|---|
| `children-missing-field` | The second child has no `divergence` |
| `children-title-too-long` | The first title is 121 characters (the limit is 120) |
| `children-wrong-count` | Two children instead of three |
| `children-timeoffset-not-number` | The second child's `timeOffset` is a string |
| `children-text-instead-of-tool` | Plain text that looks like the children as JSON, with no tool call (`end_turn`) |
| `children-max-tokens` | Cut off at `max_tokens` partway through the tool call: two children and the start of a third |

Never put a real key, a real person’s data or anything from a real user’s tree in a fixture.
