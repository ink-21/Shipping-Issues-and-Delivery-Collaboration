import unittest
from datetime import datetime, timedelta, timezone
from tempfile import TemporaryDirectory

from app.agent import run_agent
from app.store import BusinessError, Store


class AssignmentTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = Store(folder.name)
        self.sid = "YC-DEMO-001"

    def ask(self, role="dispatcher"):
        result = run_agent(self.store, {"role": role, "message": self.sid + " 分派建议"})
        self.assertEqual(result["skill"], "suggest_assignment")
        self.assertEqual(result["requires_confirmation"], bool(result["assignment"]))
        self.assertEqual(result["model_status"], "skipped")
        return result["assignment"]

    def confirm(self, proposal, **changes):
        body = {**proposal, "role": "dispatcher", "confirmed": True, **changes}
        self.store.confirm_assignment(body.pop("shipment_id"), body)

    def test_queue_excludes_newer_location_and_requires_confirmation(self):
        proposal = self.ask()
        self.assertEqual(proposal["event_id"], "EXP-DEMO-001")
        self.assertEqual(proposal["assignee"], "叶书")
        with self.assertRaises(BusinessError):
            self.confirm(proposal, confirmed=False)
        self.assertFalse(self.store.get_shipment(self.sid, "dispatcher")["assignments"])
        self.confirm(proposal)
        self.assertIsNone(self.ask())
        with self.assertRaises(BusinessError) as error:
            self.confirm(proposal)
        self.assertEqual(error.exception.code, "ALREADY_ASSIGNED")
        self.assertEqual(len(self.store.get_shipment(self.sid, "dispatcher")["assignments"]), 1)
        self.assertTrue(self.store.list_audits(self.sid, "manager"))

    def test_road_block(self):
        self.store.add_event(self.sid, dict(role="dispatcher", event_id="B1",
                             event_type="ROAD_BLOCK", description="道路封闭"))
        proposal = self.ask("service")
        self.assertEqual((proposal["event_id"], proposal["assignee"]), ("B1", "林亦舟"))
        remaining = datetime.fromisoformat(proposal["due_at"]) - datetime.now(timezone.utc)
        self.assertAlmostEqual(remaining.total_seconds(), 1800, delta=5)

    def test_reject_location_and_past_deadline(self):
        proposal = self.ask()
        with self.assertRaises(BusinessError):
            self.confirm(proposal, event_id="LOC-DEMO-001")
        with self.assertRaises(BusinessError):
            self.confirm(proposal, due_at=(datetime.now(timezone.utc) - timedelta(days=1)).isoformat())

    def test_no_exception_or_no_permission(self):
        self.assertIsNone(self.ask("carrier"))
        self.sid = "YC-DEMO-004"
        self.assertIsNone(self.ask())

    def test_stale_and_snapshot(self):
        self.store.refresh_ms = 0
        self.assertIsNone(self.ask())
        self.store.refresh_ms = 300000
        self.store.set_system(False, "engineer")
        self.assertIsNone(self.ask())

    def test_risk_blocks_earlier_queue(self):
        self.store.add_event(self.sid, dict(role="dispatcher", event_id="E1",
                             event_type="EMERGENCY", description="紧急事故"))
        self.assertIsNone(self.ask())
