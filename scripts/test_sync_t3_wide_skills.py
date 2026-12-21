#!/usr/bin/env python3
"""Isolated unit tests for scripts/sync_t3_wide_skills.py (uses TemporaryDirectory only)."""
import json
import os
import pathlib
import tempfile
import unittest

from sync_t3_wide_skills import sync_home


def make_skill(ssot: pathlib.Path, name: str) -> pathlib.Path:
    d = ssot / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "SKILL.md").write_text(f"---\nname: {name}\n---\n# {name}\n", encoding="utf-8")
    return d


class TestSyncT3WideSkills(unittest.TestCase):
    def test_dry_run_and_apply_across_all_providers_and_preserves_custom_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="skills-t3-wide-") as td:
            home = pathlib.Path(td)
            ssot = home / ".codex-switcher" / "skills"
            make_skill(ssot, "decision-walkthrough")
            make_skill(ssot, "recollect")
            csa = make_skill(ssot, "claude-sonnet-advisor")
            # Self-referential symlink inside a skill must not break Antigravity mirroring.
            (csa / "claude-sonnet-advisor").symlink_to(csa)

            # skills.json with one legacy default-only skill and one explicitly customized skill.
            skills_json = home / ".codex-switcher" / "skills.json"
            skills_json.write_text(
                json.dumps(
                    {
                        "skills": [
                            {
                                "id": "local:decision-walkthrough",
                                "directory": "decision-walkthrough",
                                "apps": {
                                    "codex": True,
                                    "claude": False,
                                    "gemini": False,
                                    "antigravity": False,
                                    "opencode": False,
                                    "zcode": False,
                                    "grok": False,
                                    "kimi": False,
                                },
                            },
                            {
                                "id": "local:custom-disabled",
                                "directory": "custom-disabled",
                                "apps": {
                                    "codex": False,
                                    "claude": False,
                                    "gemini": False,
                                    "antigravity": False,
                                    "opencode": False,
                                    "zcode": False,
                                    "grok": False,
                                    "kimi": False,
                                },
                            },
                        ]
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )

            # Claude Account 1 (~/.claude) + account-8 (reference settings.json) + account-9 (missing skills & hooks).
            (home / ".claude" / "skills" / "synced").mkdir(parents=True)
            (home / ".claude" / "skills" / ".trash").mkdir(parents=True)
            (home / ".claude" / "skills" / "account-local-skill").mkdir(parents=True)
            (home / ".claude" / "settings.json").write_text(
                json.dumps({"advisorModel": "opus", "theme": "dark", "env": {"KEEP_ME": "1"}}),
                encoding="utf-8",
            )
            acc8 = home / ".codex-switcher" / "claude-accounts" / "account-8"
            (acc8 / "skills").mkdir(parents=True)
            (acc8 / "settings.json").write_text(
                json.dumps(
                    {
                        "advisorModel": "opus",
                        "disableClaudeAiConnectors": True,
                        "hooks": {
                            "PreToolUse": [
                                {
                                    "matcher": "mcp__t3-code__delegate_task",
                                    "hooks": [{"type": "command", "command": "spawn-guard-hook.mjs", "timeout": 10}],
                                }
                            ],
                            "PostCompact": [{"matcher": "manual|auto", "hooks": [{"type": "command", "command": "crew-memory-hook.py PostCompact", "timeout": 10}]}],
                            "SessionStart": [{"matcher": "startup|compact|resume", "hooks": [{"type": "command", "command": "crew-memory-hook.py SessionStart", "timeout": 10}]}],
                            "Stop": [{"hooks": [{"type": "command", "command": "crew-memory-hook.py Stop", "timeout": 10}]}],
                            "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "crew-memory-hook.py UserPromptSubmit", "timeout": 10}]}],
                        },
                        "skillOverrides": {"anthropic-skills:docs": "off"},
                        "permissions": {"deny": ["CronCreate", "EnterPlanMode"]},
                        "env": {"DO_NOT_LEAK": "secret"},
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
            acc9 = home / ".codex-switcher" / "claude-accounts" / "account-9"
            (acc9 / "skills" / "synced").mkdir(parents=True)
            (acc9 / "settings.json").write_text(json.dumps({"advisorModel": "opus"}), encoding="utf-8")

            # New Antigravity profile missing config/skills.
            ag_prof = home / ".t3" / "userdata" / "providers" / "antigravity" / "abc123profile"
            ag_prof.mkdir(parents=True)

            # Dry-run makes zero mutations and reports template_source.
            dry = sync_home(home, apply=False)
            self.assertEqual(dry["mode"], "dry-run")
            self.assertEqual(dry["template_source"], str(acc8 / "settings.json"))
            self.assertGreater(dry["actions_count"], 0)
            self.assertFalse((home / ".codex" / "skills").exists())
            self.assertFalse(
                (home / ".codex-switcher" / "claude-accounts" / "account-9" / "skills" / "decision-walkthrough").exists()
            )

            # Apply provisions everything cleanly.
            applied = sync_home(home, apply=True)
            self.assertEqual(applied["template_source"], str(acc8 / "settings.json"))
            self.assertGreater(applied["actions_count"], 0)

            # Codex & Gemini symlinked to SSOT.
            self.assertEqual(pathlib.Path(os.readlink(home / ".codex" / "skills")), ssot)
            self.assertEqual(pathlib.Path(os.readlink(home / ".gemini" / "skills")), ssot)

            # Claude Account 1 and account-9 received decision-walkthrough + preserved local dirs.
            for base in (
                home / ".claude" / "skills",
                home / ".codex-switcher" / "claude-accounts" / "account-9" / "skills",
            ):
                self.assertTrue((base / "decision-walkthrough").is_symlink())
                self.assertEqual(
                    pathlib.Path(os.readlink(base / "decision-walkthrough")),
                    ssot / "decision-walkthrough",
                )
                self.assertTrue((base / "synced").is_dir())
            self.assertTrue((home / ".claude" / "skills" / ".trash").is_dir())
            self.assertTrue((home / ".claude" / "skills" / "account-local-skill").is_dir())

            # Antigravity global mirror + profile symlink expose decision-walkthrough & recollect.
            ag_global = home / ".gemini" / "config" / "skills"
            self.assertTrue((ag_global / "decision-walkthrough" / "SKILL.md").is_file())
            self.assertTrue((ag_global / "recollect" / "SKILL.md").is_file())
            self.assertFalse((ag_global / "claude-sonnet-advisor" / "claude-sonnet-advisor").exists())
            self.assertEqual(pathlib.Path(os.readlink(ag_prof / "config" / "skills")), ag_global)

            # skills.json updated legacy codex-only row without clobbering custom-disabled.
            saved = json.loads(skills_json.read_text(encoding="utf-8"))["skills"]
            dw = next(s for s in saved if s["id"] == "local:decision-walkthrough")
            cd = next(s for s in saved if s["id"] == "local:custom-disabled")
            self.assertTrue(dw["apps"]["codex"])
            self.assertTrue(dw["apps"]["claude"])
            self.assertTrue(dw["apps"]["gemini"])
            self.assertTrue(dw["apps"]["antigravity"])
            self.assertFalse(cd["apps"]["claude"])
            self.assertFalse(cd["apps"]["antigravity"])

            # account-9 settings.json received all 5 hook events + defaults; env NOT leaked; IC extra keys preserved.
            s9 = json.loads((acc9 / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(s9["advisorModel"], "opus")
            self.assertTrue(s9["disableClaudeAiConnectors"])
            self.assertEqual(
                set(s9["hooks"].keys()),
                {"PreToolUse", "PostCompact", "SessionStart", "Stop", "UserPromptSubmit"},
            )
            self.assertEqual(s9["skillOverrides"], {"anthropic-skills:docs": "off"})
            self.assertIn("CronCreate", s9["permissions"]["deny"])
            self.assertNotIn("env", s9)

            ic_s = json.loads((home / ".claude" / "settings.json").read_text(encoding="utf-8"))
            self.assertEqual(ic_s["theme"], "dark")
            self.assertEqual(ic_s["env"], {"KEEP_ME": "1"})
            self.assertIn("PreToolUse", ic_s["hooks"])

            # Second run is 100% idempotent (0 actions).
            again = sync_home(home, apply=True)
            self.assertEqual(again["actions_count"], 0)

    def test_template_precedence_matches_rust_and_reports_source(self) -> None:
        with tempfile.TemporaryDirectory(prefix="skills-tpl-prec-") as td:
            home = pathlib.Path(td)
            slots = home / ".codex-switcher" / "claude-accounts"
            tpl_hook = lambda tag: {
                "advisorModel": tag,
                "hooks": {"Stop": [{"hooks": [{"type": "command", "command": f"echo {tag}"}]}]},
            }
            # Create account-10, account-7, secondary, and ~/.claude/settings.json.
            for rel, tag in (
                (".claude/settings.json", "ic"),
                (".codex-switcher/claude-accounts/account-10/settings.json", "acc10"),
                (".codex-switcher/claude-accounts/account-7/settings.json", "acc7"),
                (".codex-switcher/claude-accounts/secondary/settings.json", "secondary"),
            ):
                p = home / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(json.dumps(tpl_hook(tag)), encoding="utf-8")

            # 1. Fixed slot `secondary` beats `account-7` (even though 'account-7' < 'secondary' alphabetically).
            res1 = sync_home(home, apply=False)
            self.assertEqual(res1["template_source"], str(slots / "secondary" / "settings.json"))

            # 2. Removing secondary's hooks makes `account-7` beat `account-10` numerically.
            (slots / "secondary" / "settings.json").write_text("{}", encoding="utf-8")
            res2 = sync_home(home, apply=False)
            self.assertEqual(res2["template_source"], str(slots / "account-7" / "settings.json"))

            # 3. Explicit claude-settings-template.json beats all slots.
            explicit = home / ".codex-switcher" / "claude-settings-template.json"
            explicit.write_text(json.dumps(tpl_hook("explicit")), encoding="utf-8")
            res3 = sync_home(home, apply=False)
            self.assertEqual(res3["template_source"], str(explicit))


if __name__ == "__main__":
    unittest.main()
