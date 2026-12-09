"""Upgrade a pre-versioned portable installation while preserving its private state."""
import contextlib
import fcntl
import json
from pathlib import Path
import plistlib
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "host"))
import install
import onboard
import portable_deploy


class PortableHostUpdate(unittest.TestCase):
    def setUp(self):
        self.resources = contextlib.ExitStack()
        self.addCleanup(self.resources.close)
        use = self.resources.enter_context
        self.root = Path(use(tempfile.TemporaryDirectory())).resolve()
        app = self.root / "host-state"
        app.mkdir(mode=0o700)
        agents = self.root / "agents"
        agents.mkdir()
        self.binding = dict(docker=onboard.DOCKER, project="dsh", service="web", composeFile=str(self.root / "compose.yml"),
                            projectDirectory=str(self.root), containerId="a" * 64,
                            container="fixture", hostPort=4300,
                            storage=dict(data=dict(type="volume", source="fixture-data"),
                                         workspace=dict(type="volume", source="fixture-work")))
        self.at = "22:48"
        self.instance = app / "instances" / install.binding_id(self.binding)
        self.state = self.instance / "state"
        self.state.mkdir(mode=0o700, parents=True)
        self.record = self.state / "binding.json"
        install.atomic_file(self.record, json.dumps(self.binding).encode())
        self.database = self.state / "worker.sqlite"
        with contextlib.closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE jobs (id TEXT PRIMARY KEY)")
            db.execute("INSERT INTO jobs VALUES ('old-task')")
        self.old = self.instance / "release-fixture" / "host"
        self.old.mkdir(parents=True)
        for name in ("worker.py", "portable_deploy.py"):
            (self.old / name).touch()
        label = install.LABEL + "." + install.binding_id(self.binding)
        self.path = agents / (label + ".plist")
        self.path.write_bytes(install.plist(self.old, self.root, self.state, self.at, label=label,
                                            driver="portable_deploy.py", volume=True))
        self.original = self.path.read_bytes()
        self.loaded = True
        self.launched = []
        use(patch.object(install, "APP", app))
        use(patch.object(install, "agents_directory", return_value=agents))
        use(patch.object(install.subprocess, "run", side_effect=self.launchctl))
        use(patch.object(install, "bootstrap", side_effect=self.start))
        self.admit = use(patch.object(portable_deploy, "inspect_binding"))

    def launchctl(self, args, **_):
        if args[1] == "bootout":
            self.assertTrue(self.loaded)
            self.loaded = False
            code = 0
        else:
            self.assertEqual(args[1], "print")
            code = 0 if self.loaded else 113
        return subprocess.CompletedProcess(args, code)

    def start(self, _, destination):
        args = plistlib.loads(destination.read_bytes())["ProgramArguments"]
        host = Path(args[1]).parent
        self.assertFalse(self.loaded)
        self.launched.append(host)
        self.loaded = True
        if host != self.old:
            (host.parent / "worker-ready").touch()

    def test_native_confirmation_updates_only_worker_and_driver(self):
        recorded = dict(self.binding, composeSelected=True)
        install.atomic_file(self.record, json.dumps(recorded).encode())
        state_before = [p.read_bytes() for p in (self.record, self.database)]
        self.assertEqual(install.existing_target(self.binding).version, "0.2.0")
        with patch.object(onboard, "select_deployment", return_value=self.binding), \
             patch.object(onboard, "native") as dialog, patch.object(onboard, "note") as note:
            onboard.onboard()
            self.assertEqual(dialog.call_count, 1)
            self.assertIn(self.at, dialog.call_args.args[1])
            self.assertIn(install.PORTABLE_HOST_VERSION, note.call_args.args[0])
            onboard.onboard()
            self.assertEqual(dialog.call_count, 1)
        active = install.existing_target(self.binding)
        self.assertEqual((active.version, active.plan), (install.PORTABLE_HOST_VERSION, self.at))
        self.assertEqual(self.launched, [active.host])
        self.admit.assert_called_once_with(recorded)
        updated = plistlib.loads(self.path.read_bytes())
        updated["ProgramArguments"] = [arg.replace(str(active.host), str(self.old)) for arg in updated["ProgramArguments"]]
        self.assertEqual(updated, plistlib.loads(self.original))
        self.assertEqual([p.read_bytes() for p in (self.record, self.database)], state_before)

    def test_startup_failure_rolls_back_original_worker_without_replacing_data(self):
        with patch.object(install, "wait_for_worker", side_effect=RuntimeError("failed to start")):
            with self.assertRaisesRegex(install.RefreshError, "已恢复"):
                install.update_portable(self.binding, install.existing_target(self.binding))
        self.assertTrue(self.loaded)
        self.assertEqual(self.path.read_bytes(), self.original)
        self.assertEqual(self.launched[-1], self.old)
        self.assertFalse(self.launched[0].exists())
        self.assertEqual(install.existing_target(self.binding).version, "0.2.0")
        self.assertEqual(json.loads(self.record.read_bytes()), self.binding)
        with contextlib.closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT id FROM jobs").fetchall(), [("old-task",)])

    def test_pending_operation_or_changed_binding_prevents_restart(self):
        old = install.existing_target(self.binding)
        with open(self.state / "operation.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            with self.assertRaisesRegex(install.RefreshError, "任务结束"):
                install.update_portable(self.binding, old)
        journal = self.state / "portable-transaction.json"
        journal.touch()
        with self.assertRaisesRegex(install.RefreshError, "尚未恢复"):
            install.update_portable(self.binding, old)
        journal.unlink()
        with self.assertRaisesRegex(install.RefreshError, "原绑定"):
            install.update_portable(dict(self.binding, containerId="b" * 64), old)
        self.admit.side_effect = portable_deploy.Unsupported("已选容器、镜像、Compose 或挂载已变化")
        with self.assertRaisesRegex(portable_deploy.Unsupported, "已变化"):
            install.update_portable(self.binding, old)
        self.assertTrue(self.loaded)
        self.assertFalse(self.launched)
        self.assertEqual(self.original, self.path.read_bytes())
