import contextlib
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import deploy  # noqa: E402


class DeployArgumentTests(unittest.TestCase):
    def test_bump_rejects_modes_that_do_not_build_the_local_tree(self):
        for args in (
            ["--git", "--bump"],
            ["--install-only", "--bump"],
            ["--git", "--install-only", "--bump"],
        ):
            with self.subTest(args=args):
                with (
                    mock.patch.object(sys, "argv", ["deploy.py", *args]),
                    mock.patch.object(deploy, "bump_release") as bump,
                    mock.patch.object(deploy, "sync_via_git") as sync_git,
                    mock.patch.object(deploy, "sync_local_to_server") as sync_local,
                    mock.patch.object(deploy.subprocess, "run") as run,
                    contextlib.redirect_stderr(io.StringIO()),
                    self.assertRaises(SystemExit) as raised,
                ):
                    deploy.main()
                self.assertEqual(raised.exception.code, 2)
                bump.assert_not_called()
                sync_git.assert_not_called()
                sync_local.assert_not_called()
                run.assert_not_called()

    def test_bump_remains_valid_for_a_local_source_build(self):
        with (
            mock.patch.object(sys, "argv", ["deploy.py", "--bump", "--build-only"]),
            mock.patch.object(deploy, "bump_release") as bump,
            mock.patch.object(deploy, "sync_local_to_server") as sync_local,
            mock.patch.object(deploy, "sync_via_git") as sync_git,
            mock.patch.object(deploy, "build_package", return_value="/tmp/mock.apk"),
            mock.patch.object(deploy, "install_to_router") as install,
            mock.patch.object(deploy, "log"),
        ):
            deploy.main()
        bump.assert_called_once_with(ROOT)
        sync_local.assert_called_once()
        sync_git.assert_not_called()
        install.assert_not_called()


BASH = shutil.which("bash")
HANDLER = "/usr/share/ucode/luci-round/round-cache.uc"
PREFIXES = [
    f"/luci-static/round={HANDLER}",
    f"/luci-static/resources/menu-round.js={HANDLER}",
    f"/luci-static/resources/view/round={HANDLER}",
]
TMP_ROOT = ROOT / "out" / "test-tmp"


def bash_path(value: Path) -> str:
    if os.name != "nt":
        return str(value)
    posix = value.as_posix()
    return f"/{value.drive[0].lower()}/{posix[3:]}"


def write_shell(path: Path, content: str):
    path.write_text(content, encoding="utf-8", newline="\n")
    path.chmod(0o700)


@unittest.skipUnless(BASH, "Git Bash or another bash runtime is required")
class UciDefaultsTests(unittest.TestCase):
    def setUp(self):
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        self.case_dir = Path(tempfile.mkdtemp(prefix="uci-defaults-", dir=TMP_ROOT))
        self.state = self.case_dir / "state"
        self.bin = self.case_dir / "bin"
        self.state.mkdir()
        self.bin.mkdir()
        self.config = self.case_dir / "uhttpd.conf"
        self.config.write_text("", encoding="utf-8", newline="\n")
        self.restart = self.case_dir / "restart-uhttpd"
        write_shell(
            self.restart,
            "#!/bin/sh\nprintf 'restart\\n' >> \"$MOCK_STATE/restarts\"\n",
        )
        write_shell(
            self.bin / "uci",
            r"""#!/bin/sh
printf '%s\n' "$*" >> "$MOCK_STATE/calls"
if [ "$1" = "-q" ]; then
    shift
fi
command=$1
shift
case "$command" in
get)
    key=$1
    file="$MOCK_STATE/$key"
    if [ ! -f "$file" ]; then
        exit 1
    fi
    if [ "$key" = "uhttpd.main.ucode_prefix" ]; then
        while IFS= read -r value || [ -n "$value" ]; do
            printf '%s ' "$value"
        done < "$file"
        printf '\n'
    else
        cat "$file"
    fi
    ;;
set)
    keyvalue=$1
    key=${keyvalue%%=*}
    value=${keyvalue#*=}
    printf '%s\n' "$value" > "$MOCK_STATE/$key"
    ;;
add_list)
    keyvalue=$1
    key=${keyvalue%%=*}
    value=${keyvalue#*=}
    if [ "$key" != "uhttpd.main.ucode_prefix" ]; then
        exit 1
    fi
    printf '%s\n' "$value" >> "$MOCK_STATE/$key"
    ;;
commit)
    printf '%s\n' "$1" >> "$MOCK_STATE/commits"
    ;;
*)
    exit 1
    ;;
esac
""",
        )
        (self.state / "luci.themes.Round").write_text(
            "/luci-static/round\n", encoding="utf-8", newline="\n"
        )
        (self.state / "luci.main.mediaurlbase").write_text(
            "/luci-static/round\n", encoding="utf-8", newline="\n"
        )
        source = (ROOT / "root/etc/uci-defaults/30_luci-theme-round").read_text(
            encoding="utf-8"
        )
        source = source.replace("/etc/config/uhttpd", bash_path(self.config))
        source = source.replace(
            "/etc/init.d/uhttpd restart", bash_path(self.restart)
        )
        self.script = self.case_dir / "30_luci-theme-round"
        write_shell(self.script, source)
        self.env = os.environ.copy()
        self.env["PATH"] = str(self.bin) + os.pathsep + self.env.get("PATH", "")
        self.env["MOCK_STATE"] = bash_path(self.state)

    def tearDown(self):
        shutil.rmtree(self.case_dir)

    def run_script(self):
        result = subprocess.run(
            [BASH, bash_path(self.script)],
            cwd=self.case_dir,
            env=self.env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def prefixes(self):
        path = self.state / "uhttpd.main.ucode_prefix"
        if not path.exists():
            return []
        return path.read_text(encoding="utf-8").splitlines()

    def restart_count(self):
        path = self.state / "restarts"
        if not path.exists():
            return 0
        return len(path.read_text(encoding="utf-8").splitlines())

    def test_comment_does_not_suppress_registration(self):
        self.config.write_text(
            f"# list ucode_prefix '{PREFIXES[0]}'\n",
            encoding="utf-8",
            newline="\n",
        )
        self.run_script()
        self.assertEqual(self.prefixes(), PREFIXES)
        self.assertEqual(self.restart_count(), 1)

    def test_existing_main_list_is_idempotent_and_does_not_restart(self):
        (self.state / "uhttpd.main.ucode_prefix").write_text(
            "\n".join(PREFIXES) + "\n", encoding="utf-8", newline="\n"
        )
        self.run_script()
        self.assertEqual(self.prefixes(), PREFIXES)
        self.assertEqual(self.restart_count(), 0)
        calls = (self.state / "calls").read_text(encoding="utf-8")
        self.assertNotIn("add_list", calls)

    def test_other_section_does_not_suppress_main_registration(self):
        other_values = "\n".join(
            f"\tlist ucode_prefix '{value}'" for value in PREFIXES
        )
        self.config.write_text(
            f"config uhttpd 'other'\n{other_values}\n",
            encoding="utf-8",
            newline="\n",
        )
        self.run_script()
        self.assertEqual(self.prefixes(), PREFIXES)
        self.assertEqual(self.restart_count(), 1)

    def test_repeated_execution_adds_no_duplicates_and_restarts_once(self):
        self.run_script()
        self.run_script()
        self.assertEqual(self.prefixes(), PREFIXES)
        self.assertEqual(self.restart_count(), 1)


class DocumentationTests(unittest.TestCase):
    def test_readme_does_not_send_a_fresh_clone_to_an_untracked_preview(self):
        tracked = subprocess.run(
            ["git", "ls-files", "--", "preview/index.html"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        ).stdout.strip()
        if not tracked:
            readme = (ROOT / "README.md").read_text(encoding="utf-8")
            self.assertNotIn("preview/index.html", readme)


if __name__ == "__main__":
    unittest.main()
