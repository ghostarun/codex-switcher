#!/usr/bin/env python3
"""Idempotent T3-wide skill sync/backfill for Codex, Claude, Gemini, and Antigravity.

Defaults to --dry-run (zero filesystem mutations). Pass --apply to perform changes.
Stdlib only; safe to run against temporary homes for isolated testing.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import sys
from typing import Any

T3_WIDE_APPS = ("codex", "claude", "gemini", "antigravity")
OTHER_APPS = ("opencode", "zcode", "grok", "kimi")
CLAUDE_FIXED_SLOTS = ("secondary", "tertiary", "quaternary", "quinary", "senary")
ANTIGRAVITY_MANIFEST = ".codex-switcher-managed.json"
SHARED_SETTINGS_KEYS = (
    "advisorModel",
    "hooks",
    "disableClaudeAiConnectors",
    "skillOverrides",
    "permissions",
)


def _ordered_claude_slot_dirs(home: pathlib.Path) -> list[pathlib.Path]:
    """Return existing Switcher Claude slot dirs in Rust `ids_in` order:
    fixed slots (secondary..senary) first, then account-N sorted numerically by N.
    """
    slots_root = home / ".codex-switcher" / "claude-accounts"
    if not slots_root.is_dir():
        return []
    ordered: list[pathlib.Path] = []
    for name in CLAUDE_FIXED_SLOTS:
        p = slots_root / name
        if p.is_dir() and not p.is_symlink():
            ordered.append(p)
    extras: list[tuple[int, pathlib.Path]] = []
    for entry in slots_root.iterdir():
        if entry.name.startswith(".") or not entry.is_dir() or entry.is_symlink():
            continue
        if entry.name.startswith("account-") and entry.name[8:].isdigit():
            extras.append((int(entry.name[8:]), entry))
    extras.sort(key=lambda pair: pair[0])
    ordered.extend(p for _, p in extras)
    return ordered


def load_claude_settings_template(
    home: pathlib.Path,
) -> tuple[dict[str, Any], pathlib.Path] | tuple[None, None]:
    candidates = [home / ".codex-switcher" / "claude-settings-template.json"]
    # Match Rust `load_shared_settings_template`: fixed slots (secondary..senary),
    # then account-N in numeric order, then ~/.claude/settings.json.
    for d in _ordered_claude_slot_dirs(home):
        candidates.append(d / "settings.json")
    candidates.append(home / ".claude" / "settings.json")
    for p in candidates:
        if not p.is_file():
            continue
        try:
            obj = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(obj, dict) or not isinstance(obj.get("hooks"), dict) or not obj["hooks"]:
            continue
        tpl = {k: obj[k] for k in SHARED_SETTINGS_KEYS if k in obj}
        if tpl:
            return tpl, p
    return None, None


def _hook_commands(rule: Any) -> list[str]:
    if not isinstance(rule, dict) or not isinstance(rule.get("hooks"), list):
        return []
    return [h["command"] for h in rule["hooks"] if isinstance(h, dict) and isinstance(h.get("command"), str)]


def merge_claude_settings(existing: dict[str, Any], template: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    merged = json.loads(json.dumps(existing))
    changes: list[str] = []
    for scalar in ("advisorModel", "disableClaudeAiConnectors"):
        if scalar not in merged and scalar in template:
            merged[scalar] = template[scalar]
            changes.append(f"+{scalar}")
    if isinstance(template.get("skillOverrides"), dict):
        dst_ov = merged.setdefault("skillOverrides", {})
        if isinstance(dst_ov, dict):
            added_ov = [k for k in template["skillOverrides"] if k not in dst_ov]
            for k in added_ov:
                dst_ov[k] = template["skillOverrides"][k]
            if added_ov:
                changes.append(f"+skillOverrides({len(added_ov)})")
    tpl_deny = (template.get("permissions") or {}).get("deny")
    if isinstance(tpl_deny, list):
        perms = merged.setdefault("permissions", {})
        if isinstance(perms, dict):
            dst_deny = perms.setdefault("deny", [])
            if isinstance(dst_deny, list):
                added_deny = [x for x in tpl_deny if x not in dst_deny]
                dst_deny.extend(added_deny)
                if added_deny:
                    changes.append(f"+permissions.deny({len(added_deny)})")
    if isinstance(template.get("hooks"), dict):
        dst_hooks = merged.setdefault("hooks", {})
        if isinstance(dst_hooks, dict):
            for event, tpl_rules in template["hooks"].items():
                if not isinstance(tpl_rules, list):
                    continue
                dst_rules = dst_hooks.setdefault(event, [])
                if not isinstance(dst_rules, list):
                    continue
                added = 0
                for rule in tpl_rules:
                    cmds = _hook_commands(rule)
                    present = any(
                        (_hook_commands(r) == cmds if cmds else r == rule) for r in dst_rules
                    )
                    if not present:
                        dst_rules.append(rule)
                        added += 1
                if added:
                    changes.append(f"+hooks.{event}({added})")
    return merged, changes


def shared_skill_names(ssot: pathlib.Path) -> list[str]:
    if not ssot.is_dir():
        return []
    names = []
    for entry in sorted(ssot.iterdir(), key=lambda p: p.name):
        if entry.name.startswith("."):
            continue
        if entry.is_dir() and not entry.is_symlink():
            names.append(entry.name)
    return names


def copy_dir_no_symlinks(src: pathlib.Path, dst: pathlib.Path) -> None:
    dst.mkdir(parents=True, exist_ok=True)
    for entry in src.iterdir():
        if entry.is_symlink():
            continue
        out = dst / entry.name
        if entry.is_dir():
            copy_dir_no_symlinks(entry, out)
        elif entry.is_file():
            shutil.copy2(entry, out)


def sync_home(home: pathlib.Path, apply: bool = False) -> dict[str, Any]:
    ssot = home / ".codex-switcher" / "skills"
    names = shared_skill_names(ssot)
    actions: list[dict[str, str]] = []

    def record(kind: str, target: pathlib.Path, detail: str) -> None:
        actions.append({"kind": kind, "target": str(target), "detail": detail})

    # 1. Reconcile ~/.codex-switcher/skills.json apps flags (legacy codex-only defaults -> T3-wide).
    skills_json = home / ".codex-switcher" / "skills.json"
    if skills_json.is_file():
        data = json.loads(skills_json.read_text(encoding="utf-8"))
        changed_skills: list[str] = []
        for item in data.get("skills", []):
            apps = item.get("apps")
            if not isinstance(apps, dict):
                continue
            legacy_codex_only = (
                apps.get("codex") is True
                and all(apps.get(k) is False for k in ("claude", "gemini", "antigravity", *OTHER_APPS))
            )
            if legacy_codex_only:
                apps["claude"] = True
                apps["gemini"] = True
                apps["antigravity"] = True
                changed_skills.append(str(item.get("id", item.get("directory", "?"))))
        if changed_skills:
            record(
                "skills_json",
                skills_json,
                f"enable claude/gemini/antigravity for {len(changed_skills)} legacy codex-only skill(s)",
            )
            if apply:
                tmp = skills_json.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
                tmp.replace(skills_json)

    # 2. Codex (~/.codex/skills) & Gemini (~/.gemini/skills) symlinks to SSOT.
    for link_path in (home / ".codex" / "skills", home / ".gemini" / "skills"):
        if link_path.is_symlink():
            if pathlib.Path(os.readlink(link_path)) == ssot:
                continue
            record("relink_dir", link_path, f"point symlink -> {ssot}")
            if apply:
                link_path.unlink()
                link_path.symlink_to(ssot)
        elif not link_path.exists():
            record("link_dir", link_path, f"create symlink -> {ssot}")
            if apply:
                link_path.parent.mkdir(parents=True, exist_ok=True)
                link_path.symlink_to(ssot)
        elif link_path.is_dir() and not any(link_path.iterdir()):
            record("link_dir", link_path, f"replace empty dir with symlink -> {ssot}")
            if apply:
                link_path.rmdir()
                link_path.symlink_to(ssot)

    # 3. Claude: ~/.claude/skills + every existing ~/.codex-switcher/claude-accounts/<slot>/skills.
    claude_dirs: list[pathlib.Path] = []
    if (home / ".claude").is_dir():
        claude_dirs.append(home / ".claude")
    claude_dirs.extend(_ordered_claude_slot_dirs(home))

    for slot_dir in claude_dirs:
        skills_dir = slot_dir / "skills"
        if skills_dir.is_symlink() and pathlib.Path(os.readlink(skills_dir)) == ssot:
            continue
        if not skills_dir.exists() and apply:
            skills_dir.mkdir(parents=True, exist_ok=True)
        for name in names:
            dst = skills_dir / name
            if dst.exists() or dst.is_symlink():
                continue
            src = ssot / name
            record("claude_link", dst, f"symlink -> {src}")
            if apply:
                skills_dir.mkdir(parents=True, exist_ok=True)
                dst.symlink_to(src)

    # 3b. Claude settings.json hooks & shared defaults parity (non-destructive merge).
    settings_tpl, template_source = load_claude_settings_template(home)
    if settings_tpl:
        for slot_dir in claude_dirs:
            sp = slot_dir / "settings.json"
            existing: dict[str, Any] = {}
            if sp.is_file():
                try:
                    loaded = json.loads(sp.read_text(encoding="utf-8"))
                    if not isinstance(loaded, dict):
                        continue
                    existing = loaded
                except Exception:
                    continue
            merged, changes = merge_claude_settings(existing, settings_tpl)
            if changes:
                record("claude_settings", sp, ", ".join(changes))
                if apply:
                    tmp = sp.with_suffix(".json.tmp")
                    tmp.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")
                    os.chmod(tmp, 0o600)
                    tmp.replace(sp)

    # 4. Antigravity global mirror (~/.gemini/config/skills).
    ag_global = home / ".gemini" / "config" / "skills"
    manifest_path = ag_global / ANTIGRAVITY_MANIFEST
    manifest_list: list[str] = []
    if manifest_path.is_file():
        try:
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                manifest_list = [str(x) for x in raw]
        except Exception:
            manifest_list = []

    missing_ag = [n for n in names if not (ag_global / n).is_dir()]
    if missing_ag or set(names) - set(manifest_list):
        record(
            "antigravity_mirror",
            ag_global,
            f"mirror {len(names)} skill(s) (missing={missing_ag or 'manifest_stale'})",
        )
        if apply:
            if ag_global.is_symlink():
                ag_global.unlink()
            ag_global.mkdir(parents=True, exist_ok=True)
            for name in names:
                dst = ag_global / name
                if dst.is_symlink():
                    dst.unlink()
                elif dst.is_dir():
                    shutil.rmtree(dst)
                elif dst.exists():
                    dst.unlink()
                copy_dir_no_symlinks(ssot / name, dst)
            manifest_path.write_text(json.dumps(names, indent=2) + "\n", encoding="utf-8")

    # 5. Existing T3 Antigravity profiles (~/.t3/userdata/providers/antigravity/*/config/skills).
    ag_profiles = home / ".t3" / "userdata" / "providers" / "antigravity"
    if ag_profiles.is_dir():
        for prof in sorted(ag_profiles.iterdir(), key=lambda p: p.name):
            if not prof.is_dir() or prof.is_symlink():
                continue
            link = prof / "config" / "skills"
            if link.is_symlink() and pathlib.Path(os.readlink(link)) == ag_global:
                continue
            if link.is_dir() and not link.is_symlink() and any(link.iterdir()):
                continue
            record("antigravity_profile_link", link, f"symlink -> {ag_global}")
            if apply:
                link.parent.mkdir(parents=True, exist_ok=True)
                if link.is_symlink():
                    link.unlink()
                elif link.is_dir():
                    link.rmdir()
                link.symlink_to(ag_global)

    return {
        "home": str(home),
        "mode": "apply" if apply else "dry-run",
        "shared_skills_count": len(names),
        "decision_walkthrough_in_ssot": "decision-walkthrough" in names,
        "template_source": str(template_source) if template_source else None,
        "actions_count": len(actions),
        "actions": actions,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=pathlib.Path, default=pathlib.Path.home())
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--dry-run", action="store_true", help="Plan only (default)")
    group.add_argument("--apply", action="store_true", help="Apply idempotent backfill")
    args = parser.parse_args(argv)
    result = sync_home(args.home, apply=bool(args.apply))
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
