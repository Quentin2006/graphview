# Container CLI output spike (Podman vs Docker)

Verbatim output captured from real local daemons so the runtime dialect table is built on
observed output, not assumptions. Commands and their output are reproduced exactly; only a
trailing `--- exit <code>` line was added per command to record the exit status.

Captured with Podman 6.2.1 (rootless) and Docker 29.10.1 (rootful) on Linux, against
`debian:stable-slim`.

### podman version --format {{.Client.Version}}
6.2.1
--- exit 0

### docker version --format {{.Client.Version}}
29.10.1
--- exit 0

### docker version --format {{.Server.Version}}
29.10.1
--- exit 0

Note: with the daemon down, the Docker *client* version still succeeds; only the server
version call fails, so server version is the reachability probe:

### docker version --format {{.Client.Version}}   (DOCKER_HOST=unix:///nonexistent.sock)
29.10.1
--- exit 0

### docker version --format {{.Server.Version}}   (DOCKER_HOST=unix:///nonexistent.sock)
failed to connect to the docker API at unix:///nonexistent.sock; check if the path is correct and if the daemon is running: dial unix /nonexistent.sock: connect: no such file or directory
--- exit 1

### docker version --format {{.Server.Version}}   (socket mode 000)
permission denied while trying to connect to the docker API at unix:///noperm.sock
--- exit 1

### podman image exists docker.io/library/debian:stable-slim
--- exit 0

### podman image exists graphview-no-such-image
--- exit 1

### docker image inspect debian:stable-slim
[
    {
        "Id": "sha256:a64d9dbf633e2a2503afac76be521dc25d9b5765150b30d31a3914d4ae969cab",
        "RepoTags": [
            "debian:stable-slim"
        ],
        "RepoDigests": [
            "debian@sha256:a64d9dbf633e2a2503afac76be521dc25d9b5765150b30d31a3914d4ae969cab"
        ],
        "Comment": "debuerreotype 0.17",
        "Created": "2026-11-23T00:00:00Z",
        "Config": {
            "Env": [
                "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
            ],
            "Cmd": [
                "bash"
            ]
        },
        "Architecture": "amd64",
        "Os": "linux",
        "Size": 116490441,
        "RootFS": {
            "Type": "layers",
            "Layers": [
                "sha256:b055712cec376d4049f24505afdf1a38a0cee859f72681b0b94683d03872bef4"
            ]
        },
        "Metadata": {
            "LastTagTime": "2026-12-10T23:56:32.202102017Z"
        },
        "Descriptor": {
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "digest": "sha256:a64d9dbf633e2a2503afac76be521dc25d9b5765150b30d31a3914d4ae969cab",
            "size": 8973
        },
        "Identity": {
            "Pull": [
                {
                    "Repository": "docker.io/library/debian"
                }
            ]
        }
    }
]
--- exit 0

### docker image inspect graphview-no-such-image
[]
Error response from daemon: No such image: graphview-no-such-image:latest
--- exit 1

### podman container exists gv-spike-capture
--- exit 0

### podman container exists gv-no-such-container
--- exit 1

### docker container inspect gv-no-such-container
[]
Error response from daemon: No such container: gv-no-such-container
--- exit 1

The existing `top` call is `top <name> -o user,pid,ppid,args`. Both runtimes accept it and
print a space-padded table; Docker also accepts `-eo` (ps-style). The headers happen to be
`USER PID PPID COMMAND`, but `parseTop` splits on whitespace and maps by header name, so it
does not depend on them:

### podman top gv-spike-capture -o user,pid,ppid,args
USER         PID    PPID COMMAND
root           1       0 /usr/bin/qemu-aarch64-static /usr/bin/sleep sleep infinity
--- exit 0

### docker top gv-spike-capture-d -o user,pid,ppid,args
USER                PID                 PPID                COMMAND
root                3631660             3631638             sleep infinity
--- exit 0

### docker top gv-spike-capture-d -eo user,pid,ppid,args
USER                PID                 PPID                COMMAND
root                3631660             3631638             sleep infinity
--- exit 0

### podman port gv-spike-capture-p
3000/tcp -> 127.0.0.1:36787
--- exit 0

### docker port gv-spike-capture-d-p
3000/tcp -> 127.0.0.1:32771
--- exit 0

### podman port gv-spike-capture      (no published ports)
--- exit 0

### docker port gv-spike-capture-d    (no published ports)
--- exit 0

### podman inspect --format '{{json .State.Status}}\n{{json .Config.Image}}\n{{json .Config.Labels}}' gv-spike-capture
"running"
"docker.io/library/debian:stable-slim"
{"graphview.graph":"g","graphview.lane":"l","graphview.server":"spike"}
--- exit 0

### docker inspect --format '{{json .State.Status}}\n{{json .Config.Image}}\n{{json .Config.Labels}}' gv-spike-capture-d
"running"
"debian:stable-slim"
{"graphview.graph":"g","graphview.lane":"l","graphview.server":"spike"}
--- exit 0

### podman ps -a --filter label=graphview.server=spike --format '{{.Names}}\t{{.Status}}\t{{.Labels}}'
gv-spike-capture	Up 1 second	graphview.graph=g,graphview.lane=l,graphview.server=spike
--- exit 0

### docker ps -a --filter label=graphview.server=spike --format '{{.Names}}\t{{.Status}}\t{{.Labels}}'
gv-spike-capture-d	Up Less than a second	graphview.graph=g,graphview.lane=l,graphview.server=spike
--- exit 0

### docker info --format '{{json .SecurityOptions}}'      (rootful daemon)
["name=seccomp,profile=builtin","name=cgroupns"]
--- exit 0

### podman info --format '{{json .Host.Security.Rootless}}'
true
--- exit 0

Rootful Docker has no `rootless` marker in its security options; a rootless Docker daemon
reports `"name=rootless"` in the same list. Ownership of files created inside a lane mount:

### docker run --rm --user 1000:1000 -e HOME=/tmp/graphview-home -v <lane>:<lane>:rw -w <lane> debian:stable-slim sh -c 'touch mine; id -u'
1000
(host: -rw-r--r-- 1 1000 1000 mine)

Docker mounts `--tmpfs` `noexec` by default, so tools installed into HOME (`npx`, `pip --user`,
`cargo`) could not execute. The lane's HOME tmpfs is therefore requested explicitly as
`--tmpfs /tmp/graphview-home:rw,exec,mode=1777` (mode 1777 keeps it writable for the mapped user;
reproduced on Docker 29.10.1).

### docker run --rm -v <lane>:/l:rw debian:stable-slim sh -c 'touch /l/root-owned'
(host: -rw-r--r-- 1 0 0 root-owned)

So `--user <uid>:<gid>` is what keeps rootful-Docker lane files host-owned; rootless Docker
(like rootless Podman) already maps the host user, so it needs no `--user`.
