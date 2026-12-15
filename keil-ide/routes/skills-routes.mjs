/**
 * Skills management HTTP routes extracted from `server.mjs`.
 * Keeps `server.mjs` leaner while preserving install, uninstall, and invocation-neutral listing contracts.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { findProjectRoot } from '../../keil-skills.mjs';
import { installSkill, uninstallSkill } from '../../keil-skill-install.mjs';

export async function handleSkillsRoute({
  req,
  res,
  url,
  settings,
  readBody,
  sendJson,
  readProjectInfo,
  listSkills,
}) {
  if (url.pathname === '/api/skills/install') {
    const body = await readBody(req);
    const project = body.project || settings.project;
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined;
    const projectRoot = info?.projectDir ? await findProjectRoot(info.projectDir) : '';
    const scope = body.scope === 'project' ? 'project' : 'user';
    const targetDir =
      scope === 'project' ? (projectRoot ? join(projectRoot, '.keil-ide', 'skills') : '') : join(homedir(), '.keil-ai', 'skills');
    if (!targetDir) {
      sendJson(res, 400, { error: '安装到工程范围需要先选择一个工程' });
      return true;
    }
    const result = await installSkill({
      source: String(body.source ?? '').trim(),
      targetDir,
      scope,
      force: body.force === true,
      descriptionMaxLength: (settings.skills ?? {}).descriptionMaxLength ?? 500,
    });
    sendJson(res, result.ok ? 200 : result.code ?? 400, result);
    return true;
  }

  if (url.pathname === '/api/skills/uninstall') {
    const body = await readBody(req);
    const project = body.project || settings.project;
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined;
    const registry = await listSkills(info?.projectDir, settings.skills);
    // Only this IDE's own tables: never delete another agent's skill, and never a
    // bundled one.
    const roots = registry.roots.filter(
      (root) => !['bundled', 'project-dsh', 'user-dsh', 'project-agents'].includes(root.source),
    );
    const result = await uninstallSkill({ name: body.name, roots });
    sendJson(res, result.ok ? 200 : result.code ?? 400, result);
    return true;
  }

  if (url.pathname === '/api/skills') {
    const project = url.searchParams.get('project') || settings.project;
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined;
    const registry = await listSkills(info?.projectDir, settings.skills);
    // Invocation-NEUTRAL summaries: the caller applies the policy at its own
    // boundary (the UI is the human surface). Bodies are never sent here — they
    // are read fresh when a skill is actually used.
    sendJson(res, 200, {
      skills: registry.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        rank: skill.rank,
        source: skill.source,
        path: skill.path,
        bytes: skill.bytes,
        invocation: skill.invocation,
      })),
      roots: registry.roots,
      problems: registry.problems,
      complete: registry.complete,
    });
    return true;
  }

  return false;
}
