# adams-cmd-lsp

LSP server and CLI linter for MSC Adams CMD files. It is bundled into the
VS Code extension (`bundled/libs/`) and also runs standalone.

## Development environment

Use **Python >= 3.11**. The server that ships in the extension bundles
pygls 3.0.0, which requires Python >= 3.11. On an older interpreter pip
resolves pygls 2.x (the package declares `pygls>=2.0`), and the tests would run
against a different library than the one that ships.

From the repository root:

```bash
# Windows (PowerShell / cmd)
py -3.11 -m venv adams-cmd-lsp\.venv
adams-cmd-lsp\.venv\Scripts\python -m pip install -e "adams-cmd-lsp[dev]"

# Linux / macOS
python3.11 -m venv adams-cmd-lsp/.venv
adams-cmd-lsp/.venv/bin/python -m pip install -e "adams-cmd-lsp[dev]"
```

Run the tests with the venv's interpreter (no activation, no `PYTHONPATH`):

```bash
cd adams-cmd-lsp
.venv/Scripts/python -m pytest -q          # Linux/macOS: .venv/bin/python
```

`.venv/` is gitignored. The tests are pure unit tests and need no Adams
installation.

### Coverage (optional)

```bash
.venv/Scripts/python -m pytest -q --cov=adams_cmd_lsp --cov-report=term
```

### Without pygls

If `pygls`/`lsprotocol` are not installed, the server-dependent test modules
skip (they do not error), so a bare `python -m pytest` runs only the
pygls-independent tests (parser, linter, schema, ...). That is not a
substitute for the venv run above.

### Re-bundling into the extension

After changing anything under `adams_cmd_lsp/`, re-bundle from the repository
root so the extension host picks it up:

```bash
npm run bundle-lsp
```
