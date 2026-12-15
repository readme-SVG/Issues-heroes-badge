import importlib.util
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("trigger_action", ROOT / "trigger action" / "trigger_action.py")
MODULE = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MODULE
SPEC.loader.exec_module(MODULE)


class TriggerActionTests(unittest.TestCase):
    def test_diff_budget_includes_the_truncation_marker(self):
        files = [SimpleNamespace(filename="large.py", patch="x" * 1_000)]
        names, diff = MODULE._collect_diff(files, 100)
        self.assertEqual(names, ("large.py",))
        self.assertLessEqual(len(diff), 100)
        self.assertIn("[Diff truncated", diff)

    def test_model_response_rejects_non_text(self):
        with self.assertRaisesRegex(ValueError, "not text"):
            MODULE.parse_model_response(None)

    def test_model_labels_are_restricted_to_repository_labels(self):
        self.assertEqual(
            MODULE.collect_labels({"severity": "high", "labels": ["Bug", "made-up", 42, "security"]}),
            ["bug", "security", "severity: high"],
        )
        self.assertEqual(MODULE.collect_labels({"labels": "bug"}), ["severity: medium"])

    def test_permalink_requires_a_real_changed_file_and_encodes_it(self):
        change = MODULE.ChangeSet("PR #1", "", ("dir/a #?.py",), "", (), "author", "abc")
        body = MODULE.build_issue_body(
            change,
            {"issue_body": "PUT_PERMALINK_HERE", "affected_file": "dir/a #?.py", "affected_line": 2},
            "owner/repo",
            "general",
        )
        self.assertIn("dir/a%20%23%3F.py#L2", body)
        body = MODULE.build_issue_body(
            change, {"issue_body": "PUT_PERMALINK_HERE", "affected_file": "invented.py"}, "owner/repo", "general"
        )
        self.assertIn("No specific file identified", body)
        change = MODULE.ChangeSet("PR #1", "", ("dir/../escape.py",), "", (), "author", "abc")
        body = MODULE.build_issue_body(
            change, {"issue_body": "PUT_PERMALINK_HERE", "affected_file": "dir/../escape.py"}, "owner/repo", "general"
        )
        self.assertIn("No specific file identified", body)
        with self.assertRaises(ValueError):
            MODULE.build_permalink("owner/repo", "abc", "dir/../escape.py", 1)

    def test_dedup_marker_does_not_match_pr_prefixes_or_user_comments(self):
        issues = [
            SimpleNamespace(number=1, pull_request=None, user=SimpleNamespace(login="github-actions[bot]"),
                            body="*Generated from PR #10 | Auto-detected role: general*"),
            SimpleNamespace(number=2, pull_request=None, user=SimpleNamespace(login="attacker"),
                            body="*Generated from PR #1 | Auto-detected role: general*"),
        ]
        repo = Mock()
        repo.get_issues.return_value = issues
        self.assertFalse(MODULE.issue_already_exists(repo, "PR #1"))
        issues.append(SimpleNamespace(number=3, pull_request=None, user=SimpleNamespace(login="github-actions[bot]"),
                                      body="*Generated from PR #1 | Auto-detected role: general*"))
        self.assertTrue(MODULE.issue_already_exists(repo, "PR #1"))

    def test_target_event_is_accepted_and_repository_is_validated(self):
        environment = {
            "EVENT_NAME": "pull_request_target", "GITHUB_TOKEN": "token", "REPOSITORY": "owner/repo",
            "PR_NUMBER": "12", "ALLOWED_USER": "Author", "GH_MODELS_TOKEN": "model",
        }
        with patch.dict(os.environ, environment, clear=True):
            settings = MODULE.read_settings()
        self.assertEqual(settings["pr_number"], 12)
        self.assertEqual(settings["allowed_users"], {"author"})
        environment["REPOSITORY"] = "../repo"
        with patch.dict(os.environ, environment, clear=True), self.assertRaises(MODULE.ConfigurationError):
            MODULE.read_settings()

    def test_redacts_credentials_from_model_prompts(self):
        text = ("token ghp_example Authorization: Bearer abc123\n"
                "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n"
                "API_KEY=generic12345\npassword: 'hiddenvalue'\nTOKEN=$TOKEN")
        redacted = MODULE.redact_sensitive_text(text)
        self.assertNotIn("ghp_example", redacted)
        self.assertNotIn("abc123", redacted)
        self.assertNotIn("secret", redacted)
        self.assertNotIn("generic12345", redacted)
        self.assertNotIn("hiddenvalue", redacted)
        self.assertIn("TOKEN=$TOKEN", redacted)

    def test_model_output_is_redacted_before_publishing(self):
        repo = Mock()
        repo.create_issue.return_value = SimpleNamespace(number=1, title="safe")
        pull_request = Mock(number=2)
        change = MODULE.ChangeSet("PR #2", "", (), "", (), "author", "abc", pull_request)
        MODULE.publish(repo, change, {
            "issue_title": "ghp_example", "issue_body": "Bearer abc123", "summary": "API_KEY=generic12345",
        }, "general", "owner/repo")
        self.assertNotIn("ghp_example", repo.create_issue.call_args.kwargs["title"])
        self.assertNotIn("abc123", repo.create_issue.call_args.kwargs["body"])
        self.assertNotIn("generic12345", pull_request.create_issue_comment.call_args.args[0])

    def test_model_requests_do_not_follow_redirects(self):
        response = Mock(status_code=200)
        response.json.return_value = {"choices": [{"message": {"content": '{"issue_title":"t","issue_body":"b"}'}}]}
        with patch.object(MODULE.requests, "post", return_value=response) as post:
            self.assertEqual(MODULE.call_model("prompt", "token")["issue_title"], "t")
        self.assertFalse(post.call_args.kwargs["allow_redirects"])


if __name__ == "__main__":
    unittest.main()
