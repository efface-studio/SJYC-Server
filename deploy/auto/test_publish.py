import io
import plistlib
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import publish
import slots

SHA = "a" * 40
REPO = "efface-studio/SJYC-Server"


class Publishing(unittest.TestCase):
    def test_only_successful_exact_merged_main_artifact(self):
        run = {
            "event": "push",
            "head_branch": "main",
            "head_sha": SHA,
            "head_repository": {"full_name": REPO},
            "status": "completed",
            "conclusion": "success",
            "id": 92,
        }
        pr = {
            "merged_at": "today",
            "base": {"ref": "main", "repo": {"full_name": REPO}},
            "merge_commit_sha": SHA,
            "number": 2,
            "title": "수정",
        }
        art = {"name": "production-" + SHA, "expired": False, "id": 4, "digest": "sha256:foo"}

        def gh(_, endpoint):
            if endpoint.startswith("actions/workflows"):
                return {"workflow_runs": [run]}
            if endpoint.endswith("/pulls"):
                return [pr]
            return {"artifacts": [art]}

        with patch.object(publish, "github", side_effect=gh):
            self.assertEqual(publish.candidate("Server", SHA)["pr"], 2)
            for field, value in (
                ("event", "pull_request"),
                ("head_sha", "b" * 40),
                ("conclusion", "failure"),
            ):
                with patch.dict(run, {field: value}):
                    self.assertIsNone(publish.candidate("Server", SHA))
            with patch.dict(pr, {"merged_at": None}):
                self.assertIsNone(publish.candidate("Server", SHA))

    def test_release_retry_does_not_deploy_again(self):
        state = {
            "Client": {"last": "old", "pending": {"sha": SHA, "verified": "정상", "tag": "2026-12-08.1"}}
        }
        with (
            patch.object(publish, "head", return_value=SHA),
            patch.object(publish, "download", side_effect=AssertionError),
            patch.object(publish, "release_notes") as notes,
            patch.object(publish, "report"),
            patch.object(publish, "prune_files"),
        ):
            publish.process("Client", state, lambda: None)
            publish.process("Client", state, lambda: None)
            notes.assert_called_once()
        self.assertEqual(state["Client"], {"last": SHA})

    def test_archive_cannot_escape_release_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            archive = root / "artifact.tgz"
            with tarfile.open(archive, "w:gz") as tar:
                data = b"invalid"
                f = tarfile.TarInfo("../outside")
                f.size = len(data)
                tar.addfile(f, io.BytesIO(data))
            with self.assertRaises(tarfile.FilterError):
                publish.unpack(archive, root / "stage")
            self.assertFalse((root / "outside").exists())

    def test_failed_public_revision_restores_original_tunnel(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tunnel = root / "tunnel.yml"
            config = "metrics: 127.0.0.1:20249\n  service: http://127.0.0.1:4200\n"
            tunnel.write_text(config)
            agent = root / "tunnel.plist"
            agent.write_bytes(
                plistlib.dumps({"ProgramArguments": ["cloudflared", "--config", str(tunnel), "run"]})
            )
            proc = MagicMock()
            proc.__enter__.return_value = proc
            proc.poll.return_value = None

            def immediate(predicate):
                if not predicate():
                    raise RuntimeError("failed probe")

            with (
                patch.object(slots, "TUNNEL", tunnel),
                patch.object(slots, "PROD", root),
                patch.object(slots, "conf", return_value=agent),
                patch.object(slots, "install_slot"),
                patch.object(slots, "fetch", return_value='{"readyConnections":4}'),
                patch.object(slots, "wait", side_effect=immediate),
                patch.object(slots, "probe", return_value=False),
                patch.object(slots.subprocess, "Popen", return_value=proc),
                patch.object(slots.subprocess, "run") as reload,
            ):
                with self.assertRaises(RuntimeError):
                    slots.activate("Server", root, SHA, lambda: True)
                self.assertEqual(tunnel.read_text(), config)
                self.assertEqual(reload.call_count, 2)
                proc.terminate.assert_called_once()
                self.assertFalse((root / "active-api-slot").exists())

    def test_scoped_route_selection(self):
        cfg = "  service: http://127.0.0.1:3200\n  service: http://127.0.0.1:4251\n"
        self.assertEqual(slots.active("Client", cfg), ("web", 3200))
        self.assertEqual(slots.active("Server", cfg), ("production-api-green", 4251))
        with self.assertRaises(RuntimeError):
            slots.active("Server", cfg + "  service: http://127.0.0.1:4200\n")


if __name__ == "__main__":
    unittest.main()
