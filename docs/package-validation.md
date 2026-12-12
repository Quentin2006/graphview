# Verified downloadable package

The **Package verification** GitHub Actions workflow runs on pull requests and pushes to `main`, and can also be started from the Actions tab with **Run workflow**. It builds the app, assembles a tarball, installs only production dependencies into the staged package, starts that staged build in production mode, and checks that its root URL returns HTML over HTTP and that the built-in skills, library entries and bundled Dockerfile are present (they are resolved next to the server modules, so they must be staged with the app). Startup uses a temporary project directory, so verification does not touch repository or user project data.

On pushes to `main` and manual runs (not pull requests, where it only verifies), the workflow uploads `graphview.tar.gz` and `graphview.tar.gz.sha256` as the `graphview-<commit SHA>` artifact (14-day retention). This is a workflow artifact, not a GitHub Release. Download both files from the completed workflow run and verify the checksum in the directory containing them. The checksum file records the bare name `graphview.tar.gz`, so it only verifies next to that file:

```sh
sha256sum --check graphview.tar.gz.sha256
```

## Run the packaged app

Requirements: Node.js 22.19 or newer and npm. Extract the archive, then install runtime dependencies and start it:

```sh
tar -xzf graphview.tar.gz
cd graphview-package/app
npm ci --omit=dev
mkdir -p "$HOME/graphview-project"
PROJECT_DIR="$HOME/graphview-project" npm start
```

Open <http://127.0.0.1:4317>. `PORT` changes the port; the server intentionally listens on loopback. To use another project, set `PROJECT_DIR` to its absolute path before `npm start`. Sign in through **Settings → Accounts**; model credentials are not part of the package. The packaged README contains the same quick-start information.

## Validate locally

From the repository root, run the same build and production startup/HTTP smoke check used by CI. The following creates a temporary stage and removes it on exit:

```sh
set -eu
stage="$(mktemp -d)"
project="$stage/project"
cleanup() { kill "${server_pid:-}" 2>/dev/null || true; rm -rf "$stage"; }
trap cleanup EXIT
(
  cd app
  npm ci
  npm run build
)
mkdir -p "$stage/app" "$project"
cp -a app/dist app/src app/skills app/library app/docker app/package.json app/package-lock.json "$stage/app/"
(
  cd "$stage/app"
  npm ci --omit=dev
  PROJECT_DIR="$project" PORT=4317 NODE_ENV=production npm start > "$stage/server.log" 2>&1
) &
server_pid=$!
for attempt in $(seq 1 40); do
  if curl --fail --silent http://127.0.0.1:4317/ -o "$stage/response.html"; then break; fi
  if ! kill -0 "$server_pid" 2>/dev/null; then cat "$stage/server.log"; exit 1; fi
  sleep 1
done
test -s "$stage/response.html"
grep -qi '<html' "$stage/response.html"
# Built-in skills/library/Dockerfile ship next to the server modules and must be staged.
test -s "$stage/app/docker/Dockerfile"
curl --fail --silent http://127.0.0.1:4317/api/skills | grep -q 'graphview-architect'
curl --fail --silent http://127.0.0.1:4317/api/library | grep -q 'linear-handoff'
```
