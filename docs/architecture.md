# Package metadata

The site is a Cloudflare Worker with static assets.
The Worker renders the site pages and supplies the search, package, Cabal file, document, and import APIs.
The static assets supply the stylesheet, the scripts, the fonts, and the shell page.
D1 stores package versions and the search and dependency indexes.
D1 also stores a copy of the Cabal files in the Hackage package index.
R2 stores immutable Cabal files, JSON metadata, READMEs, and changelogs.

## Parser

The Haskell program uses `aihc-cabal-syntax` 2.0.0.0.
It reads Cabal source from stdin and writes one JSON value to stdout.
AIHC compiles the program to a WASI P3 component.
`jco-transpile` 0.16.0 produces JavaScript and core Wasm modules.
The Worker imports the core Wasm modules at build time.
Each parser call has separate stdin, stdout, and component state.

The metadata retains conditional branches.
The dependency index includes every branch and its condition.
A reverse dependency means that an imported Cabal file names the package.
It does not prove that a dependency solver can select the viewed version.
The module list includes exposed modules from every branch.
The site contains imported versions only.

## Imports

Imports are public.
The form requires an exact package name and numeric version.
The Worker can download only Cabal files and package documents from `hackage.haskell.org`.
The Worker reads the Cabal file from the copy of the Hackage index if the copy is recent.
Otherwise, or if the copy does not contain the version, the Worker downloads the Cabal file from Hackage.
It rejects redirects and files above one MiB.
It checks the parsed name and version before any write.
The request limit is ten imports per minute per IP address and Cloudflare location.

R2 keys contain the SHA-256 digest of the source.
The Worker stores both objects before it changes D1.
One D1 transaction replaces a version and its dependency index.
A repeated import can retrieve a revised Cabal file.
Old immutable objects stay in R2 for source history.

## Package documents

Imports download documents from `/package/{name}-{version}/readme.txt` and `/package/{name}-{version}/changelog.txt` on Hackage.
Hackage extracts these documents from the package source archive.
The Worker rejects redirects and limits each document to one MiB.
Each download has a 15-second timeout.
The Worker stores document bytes in R2 under keys that contain their SHA-256 digest.

The `package_documents` table stores document keys and status separately from Cabal metadata.
The status is `available`, `missing`, or `failed`.
A Hackage 404 response gives `missing` status.
Other download failures give `failed` status and do not stop the Cabal import.
Storage failures stop the import before the database changes.

One D1 transaction writes the release, dependencies, and document references after all R2 writes finish.
Repeated imports use saved `available` and `missing` results.
They try `failed` downloads again.
Existing releases without document records have `not_imported` status in the package API.
Import the version again to download its documents.

The package API includes status and digest information for both documents.
The `/api/readme/{name}/{version}` and `/api/changelog/{name}/{version}` APIs serve saved document bytes as plain text.
The Hackage endpoints do not identify the original file format.
The page shows a README as Markdown and a changelog as plain text.
`src/markdown.js` renders the README as GitHub Flavored Markdown with the unified, remark, and rehype packages.
The renderer parses raw HTML in the README.
Then `rehype-sanitize` removes each element, attribute, and URL that the GitHub sanitization schema does not allow.
The sanitizer adds the `user-content-` prefix to each `id` and `name` attribute.
The renderer changes fragment links to use this prefix.
The renderer does not show HTML comments, as GitHub does not show them.
The renderer removes relative links, because the site does not have the other files of the package.
The content security policy lets the page load images from HTTPS addresses.
The page loads Markdown images over HTTPS and does not send a referrer.
The page shows the alternative text for an image with a relative address.

## Site design

The site uses the AIHC colors, fonts, mark, and favicon from the blog and the manual.
The page loads Inter and Newsreader from `public/fonts`.
Each font file name contains the first eight characters of the SHA-256 digest of the file.
The `public/_headers` file gives `/fonts/*` a one-year immutable cache.
Change the file name and all references when you change a font file.
The font faces use `font-display: optional`, so the browser does not change fonts after the first paint.
Both pages preload both font files.
`public/theme.js` sets the theme before the page draws.
The theme button cycles through the system, light, and dark modes, as in the manual.
The shell page uses the same header, footer, stylesheet, and theme script as the package pages.
The browser stores the selected mode under the `aihc-theme` key.

The home page shows the package search first.
The import form is in a dialog.
The footer link and the empty search results open this dialog.

The package page shows the package name, version, and synopsis.
Tabs show the description, README, API, dependencies, dependents, changelog, and Cabal fields.
Each tab has a URL, for example `/package/text/2.1.4/readme`.
A search has a URL, for example `/search?q=Data.Text`.
The Worker renders the home page, the search page, and the package pages with the templates in `src/pages.js`.
`src/html.js` escapes all values in the templates.
Each page has a title, a description, a canonical link, and Open Graph fields for link previews.
Search pages and error pages have a `noindex` robots field.
`/sitemap.xml` lists all imported versions and `/robots.txt` points to it.
A page response has a one-minute browser cache. An error page has no cache.
The pages work without scripts.
`public/app.js` adds the import dialog and shows search results while the visitor types.
The README tab opens first if the README is available.
Otherwise, the description tab opens first.
`src/haddock.js` renders the Haddock markup in package descriptions as HTML text.
A line that contains only a period starts a new paragraph.

## Hackage index copy

The site keeps a copy of the Hackage package index in D1.
The copy decreases the number of requests to `hackage.haskell.org`.
The index file `01-index.tar` contains each Cabal file revision and each `preferred-versions` file.
In December 2026, the index contained about 203,000 Cabal files with a total size of 739 MB.
About 1,300 Cabal files change each month.

Hackage only adds entries to the end of `01-index.tar`.
Thus, a sync reads only the bytes after the last saved entry.
`src/hackage-index.js` contains the tar reader, the sync steps, and the read functions.

The `hackage_cabal` table stores the bytes of each Cabal file revision as a BLOB.
The bytes are not changed, because some Cabal files are not valid UTF-8.
The revision is the number of earlier index entries for the same package version.
The `index_offset` column contains the position of the entry in the index.
This column is unique, so a repeated sync of the same bytes does not add rows.
The `hackage_preferred` table stores the version range from each `preferred-versions` file.
The `hackage_index_state` table stores the sync position, the index length, the sync time, and the sync lease.

### Sync

The documentation Workflow Worker has a Cron Trigger at 17 minutes after each hour.
The trigger starts one `HackageIndexWorkflow` instance for each hour.
The instance takes a lease in D1, so only one instance reads the index at a time.
A lease stops after 15 minutes without progress.

The instance reads the index length from `snapshot.json`, which is less than 1 KiB.
If the index has no new entries, the instance stops.
Otherwise, the instance requests the new bytes with HTTP range requests of at most 4 MiB.
Each step writes the complete entries in one range and then saves the new position.
The sync stops with an error if the index becomes shorter.
After the index entries, the sync gets the Hackage statuses for at most 50 packages in each step.

The first sync reads the complete index of about 1 GB in about 250 steps.
It does not need a separate script.
After the first sync, a normal sync makes two small requests to Hackage.
The data in the copy is at most about one hour old.

### Use of the copy

The copy is recent when a sync read the complete index during the last three hours.
The planner, the import API, and the Cabal file proxy use only a recent copy.
If the copy is not recent, they download the data from Hackage as before.
Thus, a stopped sync does not give old data for more than three hours.

The planner gets version lists from the `hackage_cabal` and `hackage_preferred` tables.
A version in the preferred range has `normal` status.
A version outside the range has `deprecated` or `unpreferred` status on Hackage.
The index has one range for both, so the range cannot separate them.
Thus, the sync gets `/package/{name}.json` from Hackage for each package with a new `preferred-versions` entry.
The `statuses` column of `hackage_preferred` keeps this answer.
About 1,400 packages have an entry, and few entries change each month.
If the statuses are not available yet, versions outside the range get `deprecated` status.
In a sample of 15 packages, this value was correct for 13 packages.

### Public routes

Other programs, such as the AIHC compiler, can use the copy instead of Hackage.
Each route has the same path as on Hackage, after the `/hackage` prefix.
Replace `https://hackage.haskell.org` with `https://hackage.aihc.app/hackage`.

| Route | Content | Cache time |
| --- | --- | --- |
| `/hackage/package/{name}.json` | The version list | 10 minutes |
| `/hackage/package/{name}-{version}/{name}.cabal` | The newest Cabal file revision | One hour |
| `/hackage/package/{name}-{version}/revision/{n}.cabal` | Cabal file revision `n` | One year |
| `/hackage/package/{name}-{version}/{name}-{version}.tar.gz` | The source archive from Hackage | One hour |

The routes use the copy only when it is recent.
If the copy is not recent, or if it does not contain the package or version, the routes get the file from Hackage.
Thus, a package that a maintainer uploaded after the last sync is available immediately.
A missing file gives status 404.

The copy does not contain READMEs, changelogs, or source archives.
These files still come from Hackage.

## Statistics

The `/stats` page shows the package count, the version count, and the documentation build count from D1.
It shows the D1 database size from the `size_after` field of the D1 query result.
The R2 storage size and the traffic data come from the Cloudflare GraphQL Analytics API.

The traffic data includes requests, visits, and response bytes for `hackage.aihc.app` and `haddock.aihc.app`.
It covers the last 30 days, which is the maximum period for adaptive HTTP data on the Free plan.
A visit is a page view that comes from another site or from a direct link.
Cloudflare does not supply a count of unique visitors for one host.

The Worker keeps the analytics result in the edge cache for one hour.
If the API request fails, the page shows the D1 values and tells the reader that the other data is not available.
If the API returns only part of the data, the page shows that part, and the Worker keeps the result for five minutes only.
The Worker logs API errors as `analytics-error` events.
The `ANALYTICS_ACCOUNT_ID` and `ANALYTICS_ZONE_ID` variables in `wrangler.jsonc` identify the account and the `aihc.app` zone.
The `CLOUDFLARE_ANALYTICS_TOKEN` Worker secret must have Account Analytics Read and Zone Analytics Read permissions.
Set the secret with `npx wrangler secret put CLOUDFLARE_ANALYTICS_TOKEN`.
For local development, put the token in `.dev.vars`.

## Development

Use Node.js 24, Nix, Git, and Just.
Build the components on Linux with an x86-64 or ARM64 processor.
On macOS, download the `worker-build` artifact from a successful continuous integration (CI) run into the checkout.
Run `npm ci`.
Continue at step 3.

1. Run `npm ci`.
2. Run `just build`.
3. Run `just check`.
4. Run `npx wrangler d1 migrations apply DB --local`.
5. Run `npm run dev`.

The development command starts the site Worker and the documentation Workflow Worker.

### Local documentation preview

Use this procedure to change the documentation pages on macOS without the component builds.

1. Run `node scripts/seed-docs.mjs RESULT_ID`.
2. Start the site Worker with `npx wrangler dev --config wrangler.jsonc`.
3. Open `http://localhost:8787/docs/RESULT_ID`.

The script copies a published result and its plan from `hackage.aihc.app` into the local D1 and R2 stores.
Without a result identifier, it copies one `array-0.5.8.0` result.
Add `--import` while the Worker runs to also import the package release.
Wrangler reloads the Worker when `src/`, `documentation/`, or `public/` changes.
Pages have a one-minute browser cache, so reload the page after a change.
`.claude/launch.json` starts the same Worker for the Claude Code preview.

The lock files `parser/aihc.lock`, `haddock/aihc.lock`, and `planner/aihc.lock` fix dependency versions and Cabal revisions.
The tests use Cabal fixtures through the real Wasm parser.
Worker tests use local D1 and R2 and a fixture source for Hackage requests.

### Nix builds

A Nix derivation specifies build inputs and outputs.
`flake.lock` fixes both compiler revisions and their Nix dependencies.
The `parser`, `haddock`, and `planner` derivations compile the Wasm components separately.
The `parser-assets`, `haddock-assets`, and `planner-assets` derivations produce JavaScript, core Wasm modules, and browser archives.
The `toolchain` derivation supplies the compressed browser C toolchain.
`shell/toolchain.json` fixes its revision and SHA-256 digests.

The `components` derivation collects these outputs.
The `parser-style` and `planner-style` derivations check Haskell formatting and lint rules.
CI also caches this check, so unchanged parser sources do not need the lint tools again.

Run `nix build .#components` to build all component assets.
Run `scripts/build-components.sh` to also copy these assets into the checkout.
`just build` uses this script, then builds the browser shell.
The parser and Haddock build scripts select their separate asset derivations.
Repeated commands use the existing Nix store outputs.
Changes to site pages, styles, or Worker code do not change these derivations.

`nix/sources.json` records hashes for every locked Hackage archive and Cabal revision.
Nix downloads these files before compilation.
`nix/hackage-cache.py` prepares an index that contains only the locked Cabal revisions.
The compiler uses this index and the downloaded sources with `--locked`.
The CI build sandbox prevents network access during compilation.
The build does not run `cabal update` or download the full Hackage index.

Update compiler inputs in `flake.lock` on Linux.
After a dependency lock change, run `python3 scripts/update-nix-sources.py`.
Review the changed hashes with the changed lock entries.
After an npm dependency change, update `npmDepsHash` in `flake.nix` with the result from `prefetch-npm-deps package-lock.json`.
Run `python3 -m unittest discover -s test -p '*_test.py'` with Python 3.12 or later to check dependency coverage and index offsets.

## Deployment

The `main` branch requires a PR and the `check` status.
The rule applies to administrators.
Each push to `main` runs checks and deploys the checked build.

GitHub Actions stores the Nix component outputs in a binary cache.
Its key includes the compiler locks, component sources, dependency hashes, and asset build scripts.
An exact cache match restores the outputs without compiler evaluation or compilation.
A partial match lets Nix use unchanged component outputs.
When the cache key changes, CI restores the larger compiler dependency cache.
Nix then builds only outputs that are absent from the restored store.

The check job uploads the generated modules, parser component, and complete static asset directory.
The deployment job downloads this artifact and runs `npm run deploy:built`.
It does not rebuild the shell or download the browser toolchain.
The deployment applies D1 migrations before it deploys both Workers and static assets.
The workflow uses the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
The account ID is not confidential and can also come from the Worker configuration.

The token needs Workers Scripts Edit, D1 Edit, and Workers R2 Storage Write.
Custom domain setup also needs the applicable zone permissions.
The site domain is `hackage.aihc.app`.

No compiler progress counts change in this repository.

## Browser shell

The `/shell/` page supplies a browser WASI environment.
WASI is the WebAssembly System Interface.
The page uses the browser WebAssembly engine and xterm.js terminal.
The shell source is in `shell/`.
Run `npm run build:shell` to build the static files.
The normal build and check commands also build these files.
The local deployment command builds the shell before deployment.
CI deploys the static files from the check job.

Each WASI Preview 1 command runs in a separate Web Worker.
A Web Worker runs JavaScript on a separate browser thread.
Each process has separate memory, arguments, environment variables, and file descriptors.
The shell supplies small JavaScript file utilities through the same process system.
The runtime uses `browser_wasi_shim` for WASI calls.
It does not emulate Linux.

The page keeps one filesystem for all processes in the session.
File descriptors refer to shared filesystem objects.
Workers send filesystem requests to the page through messages.
A shared response buffer lets a Worker wait for a synchronous WASI call.
Pipes use bounded shared ring buffers with atomic wait and notification operations.
The `/shell/*` response headers enable cross-origin isolation for these buffers.

The shell supports quotes, pipes, file operators, background jobs, and `wait`.
Foreground programs receive terminal input one line at a time.
Background programs receive closed input unless a pipe or file supplies input.
The Stop button and Ctrl+C terminate foreground Workers.

IndexedDB, the browser file database, stores `/home/user` after commands and uploads.
The page uses a browser lock to prevent simultaneous writes from separate tabs.
If file storage is not available, the page reports temporary storage.
The `/tmp` directory is temporary.
System directories are read-only.
Upload and download controls transfer files between the computer and the virtual filesystem.
Files remain in the browser and are not sent to the server.

Clang 8.0.1, LLD, and their WASI system files come from a fixed `binji/wasm-clang` revision.
The build checks SHA-256 digests before it compresses these assets.
The browser loads the toolchain from this site when a compiler command first needs it.
The runtime adapts the older WASI interface used by this toolchain.

The `clang` command supports one C source file, object output, optimization levels, and include and definition options.
The shell starts Clang and LLD as separate processes for compilation and linking.
Use `clang -cc1` or `wasm-ld` for direct tool access.

The runtime does not include the AIHC compiler, networking, threads, `fork`, or full terminal job control.
Symbolic links and advanced WASI polling are not supported.
Programs that need these interfaces can fail.
The tests compile C, execute the output in Workers, and check pipes, background jobs, and file storage snapshots.

### aihc-haddock

The `aihc-haddock` command is a WASI P3 component, not a Preview 1 module.
`scripts/build-haddock.sh` gets the Haddock assets from Nix and copies `haddock.wasm` into the checkout.
The Nix derivation uses `haddock/aihc.lock` and the compiler revision in `flake.lock`.
It compiles with `--target wasm32-wasip3` and `aihc-haddock -hackage`, so the component does not download the Hackage index.
The index is about 140 MB, which is too large for a browser.
The component derivations support Linux, where the build filesystem is case-sensitive.

`scripts/transpile-haddock.mjs` uses `jco-transpile` to make JavaScript and core Wasm modules.
It writes gzip files to `public/shell/haddock`.
It also writes `core-libs.tar.gz`, which holds the AIHC core library sources.
The package planner needs these sources.
The component cannot read environment variables, so the shell mounts the sources at `/core-libs`.

The shell compiles the core modules once for each page and sends them to a new Web Worker for each command.
`shell/haddock-worker.js` runs the component with the host in `shell/haddock-host.js`.
The host supplies the `wasi:cli`, `wasi:clocks`, and `wasi:filesystem` interfaces.
It does not supply a network.
The browser must support WebAssembly JSPI, which the generated component uses.

The Worker copies the files under the shell directory into an in-memory filesystem.
This directory becomes the root of that filesystem, because the component resolves relative paths against the root.
The command cannot read files outside this directory.
When the command ends, the shell copies the new and changed files back to the shell filesystem.
The command writes standard output to a pipe or to the terminal.
The command does not read standard input.

The `hackage-get NAME-VERSION` shell command downloads a package source archive and unpacks it in the current directory.
It uses the Worker route `/hackage/package/NAME-VERSION/NAME-VERSION.tar.gz`.
Hackage does not send CORS headers, so the browser cannot request it directly.
The route accepts GET and HEAD requests for source archives, Cabal files, and version lists only.
The route supplies Cabal files and version lists from the recent copy of the Hackage index when possible.
It rejects redirects and files above 64 MiB.
It does not serve the Hackage index.

Without the Hackage index, the command cannot find dependencies.
Each dependency that is not an AIHC core library must be in a subdirectory of the current directory.
Use `hackage-get` for each dependency, then use `aihc-haddock build NAME-VERSION --no-deps`.
The tests run the component through the shell in Node.js 24.

## Fixture source

`test/fixtures/text-2.1.4.cabal` contains the published Cabal file from Hackage.
Its BSD license is in `test/fixtures/text-LICENSE`.
The fixture retains the original CRLF line breaks.

## Documentation builder

`haddock.aihc.app` opens the documentation builder.
The same builder is at `/build` on `hackage.aihc.app`.
The API tab of a package opens the preferred saved result.
If a result exists, the tab link and the `/package/{name}/{version}/api` URL go to that result.
If no result exists, the API tab asks the visitor to generate and upload the documentation.
The tab runs the same steps as the builder and shows the stages and the log.
The tab always uploads the result after generation and then opens the uploaded documentation.
If the upload fails, the next attempt uses the result that the browser saved.
The API tab page and its redirect have no cache, because a visitor can upload documentation at any time.
A verified result takes precedence over a community result.
Reading documentation does not require JavaScript or browser generation support.

The builder runs a separate Web Worker with an in-memory filesystem.
It has no shell interface and cannot read the shell filesystem.
The browser must support WebAssembly JSPI and gzip decompression.
The page checks these features before a build.
Cancellation terminates the build Worker.
A build stops if one step takes more than ten minutes.
A step is one download or the documentation of one package.
Thus, a plan with many packages gets more time.
The generator writes a `progress:` line to stderr before it documents each package.
The page shows a log with the time of each step, the generator output, and any error.
The result keeps a copy of the log.

The generator uses an explicit dependency plan.
The plan fixes the package versions, Cabal revisions, flags, source hashes, generator version, and target.
The initial target is Linux on x86-64, with the LP64 headers from `aihc-haddock`.
LP64 means that pointers and C `long` values use 64 bits.
The browser platform does not change the documented target.

`haddock/web/Aihc/Haddock/Web.hs` adds the `web-build PLAN JSON HOOGLE` command to the pinned generator.
`scripts/prepare-haddock-web.mjs` installs this adapter in a copy of the pinned Haddock source before a Nix build.
The adapter selects source files with the flags and target from the plan.
It builds dependency documentation first, so the generator can resolve re-exported declarations.
The renderer uses resolved exports from model format 3 and can still show saved format 1 and format 2 results.
Format 3 adds the section headings of the module body.
A module without an export list uses these headings to divide its declarations.
The generator ignores body headings in a module with an export list, as Haddock does.
It does not run the dependency solver.
The original shell commands remain available.

The browser checks the plan hash and each downloaded file hash.
It replaces the Cabal file in each source archive with the selected revision.
It rejects unsafe archive paths, links, duplicate files, and invalid headers.
One compressed source archive can contain at most 16 MiB.
The plan can contain at most 256 packages and 96 MiB of compressed source.
The extracted sources can contain at most 128 MiB in total.

IndexedDB stores downloaded files by their hash and completed results by package version.
Storage failures do not stop a build.
The page tells the visitor when the completed result cannot be saved.
Visitors can download JSON and Hoogle text before they upload the result.
A failed upload can use the saved result without another build.

### Planning in Cloudflare

The `aihc-documentation` Worker runs the planner as Wasm inside Cloudflare Workflows.
The Haskell source uses the same `aihc-package-plan` solver as the compiler.
The deployed system does not use a native executable, a process supervisor, or a separate server.

The site starts work through the `DOC_WORKFLOW` binding.
D1 stores the public job status and the Workflow instance identifier.
Cloudflare persists successful steps and retries failed steps.
Repeated requests use the same instance.
A replaced job rejects the result of an older instance.

The Wasm solver returns a request for each missing package version list or Cabal file.
The Workflow reads that input from the copy of the Hackage index in D1.
If the copy is not recent, the Workflow fetches the input from Hackage over HTTPS and caches it for one hour.
The Workflow stores immutable copies of the input in R2.
It can resolve dependencies that are absent from the website catalogue.
The browser does not download the complete Hackage index.

Each job fixes its input files before another solver call.
Successful steps retain their input hashes across retries.
The plan records the input snapshot hash and resolution time.
This is a snapshot of fetched metadata, not a global Hackage index state.
Downloads use HTTPS and content hashes. They do not use Cabal's signed repository verification.

The imported root Cabal file fixes the root revision.
The solver uses version ranges, automatic flags, Linux conditions, and the pinned AIHC core libraries.
It returns an error when a plan exceeds the input, package, or backtracking limits.
The search dependency table is not used for resolution.

The Workflow stores source archives and selected Cabal files in R2 before it publishes a plan.
Ready plans are reused for one day. Failed plans can be retried after five minutes.
Source archives use immutable hash addresses and a shared cache.

### Uploads and publication

`POST /api/docs/uploads` creates an upload ticket for one plan and one documentation hash.
The ticket expires after thirty minutes.
`PUT /api/docs/uploads/{id}` requires the ticket token.
The API limits uploads to 8 MiB and checks the model structure, identity, and dependency list.
The model structure can have 1,000,000 JSON values and a depth of 128.
The generator writes compact JSON to keep large packages below the upload limit.
A repeated upload returns the same result address.
R2 stores the model before a D1 transaction publishes its result record.

Each public upload has `community` provenance, which identifies its source.
A schema check or checksum does not prove that a visitor ran the generator.
The documentation page shows the provenance and generation diagnostics.
Community pages have a `noindex` directive.
The renderer escapes text, restricts links, and respects explicit export lists.
It does not execute uploaded HTML or scripts.
Some inferred types, cross-package links, and table content are not available in the current generator.

A second Workflow instance rebuilds each uploaded result with the same Wasm component.
The Workflow Worker can use up to 120 seconds of CPU time for dependency documentation.
It marks the result as `verified` only when the complete output hash matches.
Public HTTP routes cannot change this status.
A failed or different rebuild leaves the result as a community contribution.
Verification confirms reproducible output from this generator, not complete Haddock compatibility.

### Cloudflare deployment

The runtime consists of two Cloudflare Workers and the visitor's browser.
`wrangler.jsonc` configures the public site Worker.
`wrangler.docs.jsonc` configures the documentation Workflow Worker.
The Workers share D1 and R2 through Cloudflare bindings.
The Workflow Worker has no public domain or workers.dev endpoint.
The separate bundles keep the Wasm planner and verifier outside the site bundle.
The Workflow bundle requires the Workers Paid plan.

`npm run deploy` applies the D1 migrations, deploys the Workflow Worker, and deploys the site Worker.
The Workflow Worker also has the hourly Cron Trigger for the Hackage index sync.
No `DOC_RUNNER_TOKEN` or planner service environment is required.
Cloudflare account credentials remain necessary for deployment through Wrangler or CI.
Visitors receive only the limited upload ticket tokens.

The build uses Node.js 24, Nix, and the pinned compiler source.
These are development tools. They are not runtime services.
`scripts/build-planner.sh` builds and copies the Nix planner assets.
`scripts/transpile-planner.mjs` produces the JavaScript bindings and static Wasm imports.
The build also copies the core Cabal files from the pinned compiler source.

The transpiler emits small suspension adapters as inline Wasm byte arrays.
`scripts/externalize-wasm.mjs` extracts those arrays into modules for both the planner and Haddock.
Cloudflare compiles every module at deployment. The Workflow does not compile downloaded code.

### Documentation checks

`npm run check` builds both Worker bundles and runs the application and Wasm planner tests.
The integration test runs both Workers and the real Workflows engine with local D1 and R2.
It resolves an unlisted dependency, stores sources, generates documentation, uploads it, and verifies the rebuild.
The test uses no runner secret.
The browser component test also checks a selected flag, a revised Cabal file, and the Linux target.

`npm run check:planner` runs the Wasm solver test and checks Haskell source with Ormolu and HLint.
No native planner process participates in these tests.

On macOS, use the CI artifacts as described in the development steps.
