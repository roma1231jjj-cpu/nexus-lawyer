# Nexus-Lawyer

**English** · [Русская версия →](README.md)

A legal assistant that answers the question and shows which norm it follows. The law database lives locally — 16 countries, 228 articles, from the Russian Civil Code to the BGB and the UCC; the connected model gets excerpts from it and must cite its sources. Documents from templates, case cards, everything on your computer. Part of the **Nexus × АутSquad** ecosystem.

We do not replace a lawyer: the app gives you the norms, the structure of a claim and the next steps, and a human makes the decision.

The interface is bilingual — Russian and English, switching is instant and needs no restart.

| English interface | Русский интерфейс |
|---|---|
Three themes, the same across every Nexus app: Midnight (near-black + amber), Ivory (warm white + amber), Aurum (dark + amber). Screenshots show the English interface.

| Midnight | Ivory | Aurum |
|---|---|---|
| ![English, Midnight](docs/screenshots/en-midnight.png) | ![English, Ivory](docs/screenshots/en-ivory.png) | ![English, Aurum](docs/screenshots/en-aurum.png) |

| Settings | Russian interface |
|---|---|
| ![Settings, English](docs/screenshots/en-settings.png) | ![Русский, Midnight](docs/screenshots/ru-chat.png) |

## Interface language

- The **RU / EN** switch lives in Settings, in the Interface block. It applies instantly: menus, headings, buttons, hints, errors and placeholders all change.
- The choice is stored in `localStorage` (`nl-lang`) and in the settings file, so the next launch opens in the selected language. Russian is the default.
- The answer language is its own Answer language option: the interface can be English while explanations are Russian (or the other way round), plus German.
- Document templates (`electron/docs.ts`) are Russian-law forms: with another country selected the screen disables export until the user confirms the document is prepared under Russian law. The wording of norms (`resources/laws/*.json`) stays in the language of that law.
- The demo conversation on the Consultation screen is served in the selected language as well.

## What it does

- **Consultation.** An answer with references to articles: the model receives excerpts from the local database (RAG) and must cite the norms. Without a model the reference mode still finds the relevant norms for a query.
- **Laws.** 16 countries, 228 norms: the Russian Constitution, civil, labour, criminal, administrative, housing, family, tax and procedural codes, consumer protection, BGB, Code civil, UCC, Limitation Act, Codice civile, Código Civil, KC, TBK, the civil codes of Kazakhstan, Belarus, Ukraine and China, Minpō, UAE and Indian law. The default country is “All countries”, so search covers the whole database rather than only Russia. Your own JSON packs are imported with schema validation, and the pack list can be reviewed and cleaned up.
- **Documents.** Six templates: pre-trial claim, court order application, labour application, consumer claim, lease agreement, power of attorney. Nothing is invented: an empty field stays as a “укажите” marker, and export buttons stay disabled until the required data is there. Amounts (`85 000`, `85,50`, `1 234 567,89`), dates, tax IDs, bank account and BIC are validated. Export to `.txt`, `.md`, `.rtf`.
- **Cases.** Cards with client, status, notes and attachments. An unsaved draft survives switching sections and a version conflict never overwrites your edits. Everything stays local in `%APPDATA%\Nexus-Юрист`.
- **Three themes.** Midnight (near-black + amber), Ivory (warm white), Aurum (dark + amber). Flat panels with hairline borders, no generic AI-looking default.
- **Model of your choice.** Ollama, llama.cpp, Ada 4B (127.0.0.1:8090), Nexus-Harness (:8848) or any OpenAI-compatible API, cloud included.

## Security and data

- Cases, attachments, chat history and document drafts are stored locally in `%APPDATA%\Nexus-Юрист` as ordinary files and in `localStorage`. The app does not add application-level encryption: access is limited by the OS account and file permissions. This is a deliberate threat model for a local offline tool, not a secrets vault.
- The API key is kept through DPAPI (Windows) or Keychain. If OS encryption is unavailable, the key stays only in memory until restart, Settings shows the actual status, and an old plain-text key is removed from disk.
- Attachments are copied into the case folder and stored as relative paths. Opening and removal validate `realpath` and ownership by that specific case, so a link outside the case folder is not opened.
- When JSON is corrupted, a `.corrupt-*` copy is kept next to it and the app reports what was recovered. A file-access error is not treated as corruption and the file is not renamed. Backups of `userData`, cloud sync and disk backups contain this data in plain text — protect them with OS controls and disk encryption.
- Chat history is saved automatically so a consultation is not lost. The clear button removes the record from `chat.json`, but does not guarantee that traces are physically erased from the drive or backups.
- The network is used only for the configured model API and the update server; cases and attachments are not uploaded automatically. Only the question and dialogue history go to the configured model.
- Built-in legal provisions are reference material. The app does not automatically confirm their current revision or official sources; verify the text in an official source before use. AI answers may not match the cited provisions, and the all-countries mode may mix jurisdictions.

## Limitations

An honest list of what the app deliberately does **not** do:

- Only the API key is encrypted (DPAPI/Keychain). Consultation history, cases, notes, attachments and document drafts are **not** encrypted by the app — they are plain files in `userData` and `localStorage`. Protection relies on the OS account, disk encryption and folder permissions. Client-data encryption is on the roadmap (see `docs/TODO.md`): it needs key management, migration of existing databases and a recovery story.
- Relevance of provisions and whether links in AI answers actually match the cited material are **not verified automatically**: excerpts carry no “verified” status, search does not check that a provision is still in force, and sources in an AI answer are references to found provisions, not a legal cross-check. Always verify against the official text (pravo.gov.ru and equivalents).

The full roadmap lives in `docs/TODO.md`.

## What's new in 1.0.15

Final wave of the fourth audit: one confirmation instead of three, a backup that neither crashes nor keeps silent, quarantine instead of blind deletion.

- **API key deletion — a single dialog** from any scenario: button click, empty-field blur, Tab+Enter all lead to one confirmation; cancelling restores the value. Covered by jsdom UI tests of real mouse/keyboard event order (5 scenarios).
- **Backup rewritten.** Containers of unfinished operations are copied as trees (previously it crashed on `tmp/<id>/data`); the copy is complete: `chat.json`, the whole `laws-user` folder (packages and import-order registry), the journal, tmp containers in place. A 256 MiB per-case limit applies; every copied file is verified by size against the source, attachments are verified per-file (the copy `manifest.json` records each file's size).
- **Errors and skips are reported:** the manifest records `skipped`; an incomplete startup copy says what didn't make it (count and names); the version marker is written only for complete copies; "fresh profile" is detected by any content, and the disk-space estimate ignores previous copies.
- **Migration is safe:** the live 1.0.9 attachment (`.deleting-*` mask) is never renamed; unknown tmp objects go to `tmp/quarantine` instead of being deleted, empty folders are removed right away; the stale-lock interception race is closed with an atomic claim; `import-order.json` damage is reported immediately at startup, with the copy path.
- **Tests:** full run 101 (96 core + 5 jsdom UI), lockfile in sync with the version (sync test included).

## What's new in 1.0.14

Reliability release from the third audit: case data survives crashes and updates, the API key no longer leaks as plaintext, and everyday operations are faster.

- **Data survives updates.** Before applying a new release, the app copies the profile — settings, cases database, notes, journal, parked files — into `userData/.backup`, keeps the last three and prunes older ones. The NSIS installer is verified not to touch the profile.
- **Crash cleanup no longer acts blindly.** With the database missing, parked files are not deleted; an ambiguous tmp state (files without journals) stops the cleanup; a content conflict keeps both versions.
- **API key.** When encryption is unavailable, saving another setting no longer writes the new key as plaintext: the previous value stays on disk.
- **Law import.** Leftovers of 1.0.9 packages migrate correctly; the import-order registry (`import-order.json`) is excluded from packages and protected from deletion.
- **Icon.** The build no longer overwrites the multi-resolution `icon.ico` — the layered-icon check is built into the build script.
- **Speed.** Database save 487 → 321 ms, country search 98 → 0.6 ms, a single database read per operation, caches for derived lists and package metadata, AI streaming batched per animation frame — text arrives in order and flushes instantly on completion.

## What's new in 1.0.13

New logo: the unified v2 mark now appears in the window icon, installer and uninstaller (Explorer), and desktop/Start-menu shortcuts. No functional changes.

## What's new in 1.0.12

Reliability fixes from the second owner audit (Н1–Н16):

- The deletion journal is written atomically (tmp + rename) with a backup copy; if the journal is damaged, crash cleanup stops and unknown objects are kept.
- A damaged cases database is no longer treated as "empty": parked files are not deleted and writes are blocked until recovery.
- A failed rollback after a write error keeps the tmp copy and the journal entry until the restore succeeds; the copy path is shown in the UI.
- A second app instance cannot start: single-instance lock plus a cross-process profile lock.
- The journal survives profile moves: relative paths, legacy absolute paths resolved against the new data folder.
- Legacy `.deleting-*` leftovers are restored after a database check; unclear leftovers are kept and reported.
- API keys: an encryption failure honestly marks the key as unsaved, manual input is not replaced by the decrypted old key, an empty unreadable field no longer wipes the ciphertext (explicit delete button with confirmation).
- Notes: three-way merge — a note deleted while saving is not resurrected by the server response.
- Error banners keep events during parallel initialization.
- The file-picker token is bound to the sender window.
- Law import: 1.0.9-style names are recognized and the import order is kept by an explicit registry, independent of the system clock.

## What's new in 1.0.11

Design system v2:

- Amber accent everywhere (#E8A33D on near-black #0B0C0E, #9A650D on warm light #F6F4EF); the "AI violet" #8B5CF6 is gone from all themes.
- Glass and glow backgrounds removed: flat panels with hairline borders, radii 4–12, skeleton loading instead of spinners, keyboard focus outlines, 1.5px-stroke icons.
- Copy without em dashes in the ru/en locales.

## What's new in 1.0.10

Re-audit fixes for security and data handling:

- Attachments are no longer wiped by the background cleanup: before cleaning, files are checked against the owning case, the deletion transaction log lives in a private tmp directory, and only unfinished transactions get restored.
- Recovery transaction log: an interrupted deletion or migration rolls back on the next launch, and the fact of recovery is shown in the interface.
- If system encryption is unavailable, a new API key is not silently written to disk: Settings show the honest “key not saved” status, and the old unencrypted key is removed.
- Attaching files to a case goes through one-time pick tokens with a 10-minute TTL and revocation: a file can only be attached right after it was chosen in the dialog.
- Note merge by ID and warning deduplication: repeated database errors do not flood the interface, and a version conflict never overwrites the text.
- Path migration understands both slash styles and the final `/cases/` layout: old attachments open after moving the database between Windows, macOS and Linux.

## Install

| Format | File | Folder |
|---|---|---|
| Portable exe | `nexus-lawyer-1.0.11-portable.exe` | `release-portable-exe/` |
| Portable zip | `nexus-lawyer-1.0.11-portable.zip` | `release-portable-zip/` |
| NSIS installer | `nexus-lawyer-setup-1.0.11.exe` | `release-installer/` |

The portable builds only need to be unpacked and run — they do not touch the registry. The installer puts the app into the user profile (no administrator rights), creates shortcuts and supports auto-updates.

From source:

```bash
npm install
npm run dev      # Vite + Electron
npm run build    # main + renderer
```

## Updates and release repository

- `electron-updater` with the GitHub provider (`roma1231jjj-cpu/nexus-lawyer`) or a custom generic server (the Custom update server field in Settings).
- `stable` / `beta` (prerelease) channels.
- The version log lives in `resources/versions.json` and is shown in the Versions tab.
- Every build is copied to `versions/v<version>/` together with a manifest and SHA-256.
- The `latest.yml` update metadata is generated when the installer is built.
- Auto-update works in the installed build (in-app download, install, restart). Portable builds are updated by replacing the exe — use the “releases on GitHub” button in the Versions tab.

To ship an update:

```bash
# bump the version in package.json and add an entry to resources/versions.json
npm run dist
# then upload the files from release-installer/ to GitHub Releases
#   nexus-lawyer-setup-<version>.exe
#   nexus-lawyer-setup-<version>.exe.blockmap
#   latest.yml
```

## Development

```bash
npm install
npm run dev      # Vite + Electron
npm run build    # main + renderer
npm run shots    # 9 screenshots (three themes, RU/EN)
npm test         # 13 tests: search, import, prompt, answer stream
npm run dist     # portable exe + portable zip + installer
```

Stack: Electron 33, React 18, TypeScript, Vite, electron-builder. No native dependencies.

Localization layer: `src/i18n/ru.ts` and `src/i18n/en.ts` (the key type is derived from the Russian dictionary), `src/i18n/index.ts` — `t()`, `useT()`, `useLang()`, locale-aware date formatting. The main process uses `electron/i18n/` (model prompt, reference answer, dialogs, updater messages).

Open the interface in a plain browser (no Electron): `npx vite --port 5182`. When `window.nexus` is missing, the renderer starts the demo bridge `src/mock.ts` and reads the law database straight from `resources/laws/*.json` — handy for layout work and screenshots.

## Layout

```
electron/        main, preload, law database, AI client, templates, updater, i18n
src/             renderer: App, views, i18n, themes, CSS
resources/laws/  law packs (JSON), read at runtime
resources/       versions.json — version log
build/           icons, rcedit resources for the exe
scripts/         main build, artifacts, screenshots, icon
docs/screenshots RU/EN screenshots for the READMEs
versions/        release manifests and artifact copies (local)
```

## Law pack format

```json
{
  "countries": [{ "code": "KZ", "name": "Kazakhstan", "flag": "🇰🇿", "region": "CIS", "system": "…", "languages": "…", "note": "…" }],
  "articles": [{ "id": "kz-gk-178", "country": "KZ", "code": "Civil Code of Kazakhstan", "codeShort": "CC KZ", "number": "art. 178", "title": "…", "text": "…", "tags": ["limitation"] }]
}
```

Import: Laws tab → “Import a pack”. Packs are validated against the schema: records without `number`/`title`/`text` are dropped with a message, and a broken file never damages the database.

## What the app does not do

- It does not invent requisites, amounts, city or dates — anything missing stays as a marker.
- It does not certify that a norm is current: excerpts carry no “verified” status, so the app keeps reminding you to check the official text (pravo.gov.ru and equivalents).
- It does not draft documents under foreign law: the templates are Russian, export for another jurisdiction requires explicit confirmation, while norms and explanations cover every country in the database.

## License

Code is MIT. The wording of norms is a reference excerpt — always check the current edition on the official portals.

Nexus × АутSquad, 2026.
