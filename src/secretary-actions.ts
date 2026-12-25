import { randomUUID } from 'node:crypto';
import { failedPrecondition, FEEDBACK_CATEGORIES, forbidden, invalidArgument, isHistorianFeatureEnabled, MARKET_CAPABILITY, MARKET_PLUGIN_ID,
  notFound, parseExternalHttpUrl, SHELL_BOOKMARK_PAGE_IDS, type HistorianFeatureMode, type PluginHostBridge } from '@hikoo-core/ai-law-contracts';
import { object } from '@hikoo-core/ai-scroll-spec';
import { nonEmptyStringSchema, parseWithSchema, z } from '@hikoo-core/ai-tide-core';
import { PLUGIN_ID, type SecretaryToolInput } from './contract.js';
import type { SecretaryAuthor } from './rules.js';
import {
  CHIEF_ONLY_DOMAINS, chiefSecretaryRequired, isChiefOnlyDomain, requireSecretaryPermission, resolveSecretaryPermissions,
  SECRETARY_PERMISSION_DOMAINS, secretaryMetaLocked, type SecretaryPermissionDomain,
} from './secretary-permissions.js';
import { resolveApprovalMode, secretaryChatListInputSchema, secretaryDispatchInputSchema, secretarySelfSettingsSchema, secretarySettingsSchema,
  type GovernedActionDraft, type SecretaryApproval, type SecretaryConfig, type SecretaryGroupBindings, type SecretarySettings } from './secretary-store.js';
import { hasGroupSecretary, id, isActiveGroup, type GroupStore, type Project } from './store.js';

type Params = Record<string, unknown>;
type Level = 'read' | 'routine' | 'high';
type Target = 'self' | 'local' | 'host' | 'core' | 'market' | `hikoo.${string}`;
export type SecretaryAction = {
  domain: SecretaryPermissionDomain; action: string; title: string;
  target: Target; method: string; fixedParams?: Params; scope?: 'chief';
} & ({ level: 'read' } | { level: GovernedActionDraft['level'] });
type ActionSpec = readonly [action: string, title: string, method?: string, fixedParams?: Params];
const levels = ['read', 'routine', 'high'] as const;
const FORCED_HUMAN_APPROVAL_ACTIONS = new Set(['gateways.save', 'gateways.delete', 'gateway.network.save']);

export function marketInstallApproval(params: Params) {
  const packageId = typeof params.id === 'string' ? params.id : '';
  const options = params.options as { providers?: unknown; routes?: unknown } | undefined;
  const configured = (value: unknown) => value !== null && typeof value === 'object' && Object.keys(value).length > 0;
  if (packageId.startsWith('provider-presets/') || configured(options?.providers) || configured(options?.routes)) return 'required';
  return /^[^/]+-templates\//.test(packageId) ? 'preview' : 'automatic';
}
const chiefActions = new Set([
  'templates.setUserTags', 'relay.delete', 'relay.get', 'preferences.get', 'relay.stop',
  'app.restart', 'autostart.get', 'templates.delete', 'relay.create', 'relay.updatePolicy',
  'listPrefs.setMany', 'autostart.set', 'relay.list', 'preferences.update', 'historian.config.saveGlobal', 'relay.send', 'listPrefs.set',
  'listPrefs.archiveCompleted',
]);

export const isSecretaryDirectoryMethod = (method: string) => method === 'secretary.list' || method === 'secretary.get';

function entries(domain: SecretaryPermissionDomain, target: Target, actions: Partial<Record<Level, readonly ActionSpec[]>>) {
  return levels.flatMap(level => (actions[level] ?? []).map(([action, title, method = action, fixedParams]): [string, SecretaryAction] =>
    [action, { domain, action, title, level, target, method, fixedParams,
      ...(isChiefOnlyDomain(domain) || chiefActions.has(action) ||
        method.startsWith('secretary.') && !isSecretaryDirectoryMethod(method) || target === 'hikoo.echoes-of-ai' ? { scope: 'chief' } : {}) }]));
}

export const ACTION_REGISTRY: ReadonlyMap<string, SecretaryAction> = new Map([
  ...entries('selfAndPreferences', 'self', { routine: [['self.configure', '修改秘书自身设定']] }),
  ...entries('selfAndPreferences', 'host', {
    read: [['preferences.get', '查看应用偏好'], ['autostart.get', '查看应用自启']],
    routine: [['preferences.update', '修改应用偏好'], ['autostart.set', '修改应用自启'], ['shell.openExternal', '在默认浏览器打开网页']],
    high: [['feedback.submit', '提交产品反馈 / Issue']],
  }),
  ...entries('selfAndPreferences', 'local', {
    read: [['secretary.list', '列出秘书'], ['secretary.get', '查看秘书'], ['secretary.nativeSessions.list', '列出秘书原生会话'],
      ['secretary.chat.list', '查看专项秘书对话进展']],
    routine: [
      ['secretary.setUserTags', '修改秘书标签'], ['listPrefs.set', '修改侧栏列表偏好'], ['secretary.dispatch', '交办专项秘书任务'],
    ],
    high: [
      ['listPrefs.setMany', '批量修改侧栏列表偏好'], ['listPrefs.archiveCompleted', '归档已完成项目组'],
      ['secretary.create', '新建秘书'], ['secretary.configure', '修改秘书设置'], ['secretary.setChief', '移交秘书长'],
      ['secretary.delete', '删除秘书'], ['secretary.start', '启动秘书', 'secretary.session.start'],
      ['secretary.stop', '停止秘书', 'secretary.session.stop'], ['secretary.interrupt', '中断秘书回合', 'secretary.session.interrupt'],
      ['secretary.session.reset', '重置秘书对话'], ['secretary.session.rotate', '换代秘书会话'],
      ['secretary.session.attach', '绑定秘书原生会话'], ['secretary.session.detach', '解绑秘书原生会话'],
      ['secretary.fallback.apply', '使用秘书的备选身份'], ['secretary.fallback.restore', '切回秘书的原身份'],
    ],
  }),
  ...entries('groupOperations', 'local', {
    read: [
      ['groups.list', '列出项目组'], ['groups.get', '查看项目组'], ['orgChart.get', '查看组织架构'],
      ['progress.get', '查看项目进展'], ['tasks.overview', '查看任务总览'], ['members.status', '查看成员状态'],
      ['templates.list', '列出项目组模板'], ['relay.list', '列出接力会话'], ['relay.get', '查看接力会话'],
      ['chat.list', '查看群消息历史'], ['members.quota.refresh', '刷新成员用量'], ['members.context', '查看成员上下文'],
      ['docs.list', '列出项目组文档'], ['docs.read', '读取项目组文档'],
      ['groups.boundaryApprovals.list', '查看项目组权限申请'],
    ],
    routine: [
      ['orgChart.save', '保存组织架构'], ['orgChart.reset', '重置组织架构'], ['orgChart.generate', '生成组织架构'],
      ['chat.send', '发送群消息'], ['chat.steer', '引导成员会话'], ['chat.resend', '重投群消息'],
      ['progress.set', '更新项目进展'], ['progress.clear', '清空项目进展'],
      ['tasks.assign', '分配任务'], ['tasks.reassign', '转派任务'], ['tasks.setStatus', '修改任务状态'],
      ['templates.save', '保存项目组模板'], ['templates.extract', '提取项目组模板'], ['relay.send', '发送接力消息'],
      ['templates.setUserTags', '修改项目组模板标签'], ['idle.dismiss', '关闭空闲提醒'],
    ],
    high: [
      ['groups.create', '新建项目组'], ['groups.update', '修改项目组配置'], ['groups.delete', '删除项目组'],
      ['groups.boundaryApprovals.decide', '审批项目组权限申请'],
      ['secretary.setGroups', '调整秘书负责的项目组'], ['members.start', '启动成员'], ['members.stop', '停止成员'],
      ['groups.setLifecycle', '修改项目组生命周期'], ['members.stopAll', '停止全部组员'],
      ['members.restart', '重启成员'], ['members.interrupt', '中断成员回合'], ['members.setDisabled', '启用或停用成员'],
      ['members.fallback.apply', '使用成员的备选身份'], ['members.fallback.restore', '切回成员的原身份'],
      ['members.recover', '修复成员会话'], ['members.directSend', '启动或直发成员'], ['templates.delete', '删除项目组模板'],
      ['relay.create', '创建接力会话'], ['relay.updatePolicy', '修改接力线程设置'], ['relay.stop', '停止接力会话'], ['relay.delete', '删除接力会话'],
    ],
  }),
  ...entries('workspaceAndRepos', 'local', {
    high: [['workspaces.quickCreate', '快速新建工作区'], ['workspaces.setArchived', '设置工作区归档状态']],
  }),
  ...entries('groupOperations', 'core', { high: [['app.restart', '重启 Hikoo']] }),
  ...entries('knowledgeAndArchive', 'local', {
    read: [
      ['historian.config.get', '查看知识提炼设定'], ['historian.knowledge.list', '列出知识条目'], ['historian.knowledge.read', '读取知识条目'],
      ['historian.jobs.list', '列出知识提炼任务'], ['historian.jobs.get', '查看知识提炼任务'], ['groups.historian.get', '查看项目组知识库'],
    ],
    routine: [
      ['historian.config.saveGlobal', '保存全局知识提炼设定'], ['historian.config.saveWorkspace', '保存工作区知识提炼设定'],
      ['historian.knowledge.save', '保存知识条目'], ['historian.jobs.start', '启动知识提炼任务'], ['historian.jobs.cancel', '取消知识提炼任务'],
      ['historian.jobs.saveDraft', '保存知识提炼草稿'], ['groups.historian.run', '提炼项目组知识'],
    ],
  }),
  ...entries('knowledgeAndArchive', 'hikoo.echoes-of-ai', {
    read: [
      ['echoes.list', '列出历史会话'], ['echoes.history', '读取历史会话'], ['echoes.search', '搜索历史会话'],
      ['echoes.catalog', '查看会话目录'], ['echoes.sources.list', '查看历史会话来源', 'echoes.sources.get'],
      ['echoes.index.status', '查看历史会话索引状态', 'echoes.sources.status'],
      ['echoes.handoff.prepare', '预览会话交接', 'echoes.handoff.preview'],
      ['echoes.historian.get', '查看历史会话知识提炼设定', 'echoes.historian.configGet'],
      ['echoes.knowledge.list', '列出历史会话知识条目'], ['echoes.knowledge.read', '读取历史会话知识条目'],
    ],
    routine: [
      ['echoes.meta.update', '更新历史会话信息'], ['echoes.sources.save', '保存历史会话来源', 'echoes.sources.set'],
      ['echoes.index.sync', '同步历史会话索引'], ['echoes.historian.run', '提炼历史会话知识', 'echoes.historian.distill'],
    ],
    high: [['echoes.continue', '续接历史会话']],
  }),
  ...entries('workspaceAndRepos', 'hikoo.library-of-ai', {
    read: [
      ['workspaces.list', '列出工作区'], ['workspaces.get', '查看工作区'],
      ['branches.list', '列出仓库分支'], ['worktrees.list', '列出工作树'],
    ],
    high: [
      ['workspaces.create', '新建工作区'], ['workspaces.update', '修改工作区'], ['workspaces.export', '导出工作区'],
      ['workspaces.clone', '克隆工作区'], ['workspaces.unregister', '注销工作区'],
      ['branches.create', '创建仓库分支'], ['worktrees.create', '创建工作树'], ['worktrees.remove', '移除工作树'],
    ],
  }),
  ...entries('aiInfraAndTooling', 'hikoo.path-of-ai', {
    read: [
      ['identities.list', '列出身份'], ['identities.get', '查看身份'], ['identities.authStatus', '查看身份登录状态', 'identities.auth.status'],
    ],
    high: [
      ['identities.save', '保存身份'], ['identities.delete', '删除身份', 'identities.remove'],
      ['identities.logout', '登出身份', 'identities.auth.logout'],
    ],
  }),
  ...entries('aiInfraAndTooling', 'core', {
    read: [
      ['harnesses.list', '列出 Harness'], ['harnesses.discover', '发现 Harness'],
      ['harnesses.nativeAssets', '查看 Harness 原生资源'], ['harnesses.nativeLinks', '查看 Harness 原生绑定'],
    ],
    high: [
      ['harnesses.save', '保存 Harness'], ['harnesses.remove', '移除 Harness'], ['harnesses.syncNativeAssets', '同步 Harness 原生资源'],
      ['harnesses.setNativeOptions', '设置 Harness 原生选项'], ['harnesses.unlinkNativeAsset', '解绑 Harness 原生资源'],
    ],
  }),
  ...entries('aiInfraAndTooling', 'hikoo.gate-of-ai', {
    read: [
      ['gateways.list', '列出网关'], ['gateways.get', '查看网关'],
      ['gateway.network.get', '查看网关路由', 'gateway.network.routing.get'],
      ['gateway.usage.get', '查看网关用量', 'gateway.usage.summary'], ['gateway.pricing.get', '查看网关价格'],
    ],
    routine: [['gateways.test', '测试网关'], ['gateways.listModels', '查询网关模型']],
    high: [
      ['gateways.save', '保存网关'], ['gateways.delete', '删除网关'],
      ['gateway.network.save', '保存网关路由', 'gateway.network.routing.save'],
    ],
  }),
  ...entries('aiInfraAndTooling', 'hikoo.hand-of-ai', {
    read: [
      ['tooling.list', '列出工具', 'tooling.items.list', { collection: 'tool-manager.tools' }],
      ['ui.skills.list', '列出技能', 'tooling.items.list', { collection: 'tool-manager.skills' }],
      ['ui.mcp.list', '列出 MCP', 'tooling.items.list', { collection: 'tool-manager.mcp' }],
      ['ui.combinations.list', '列出工具组合', 'tooling.combinations.list'],
    ],
    routine: [['ui.tags.set', '修改工具标签', 'ui.tags.save']],
    high: [
      ['ui.skills.save', '保存技能', 'ui.skills.update'], ['ui.skills.delete', '删除技能'],
      ['ui.mcp.save', '保存 MCP'], ['ui.mcp.delete', '删除 MCP'],
      ['ui.combinations.save', '保存工具组合'], ['ui.combinations.delete', '删除工具组合'],
    ],
  }),
  ...entries('channelsAndPlugins', 'local', {
    read: [['channels.list', '列出外部渠道'], ['channels.get', '查看外部渠道配置']],
    routine: [['channels.sendTest', '发送渠道测试消息']],
    high: [
      ['channels.save', '保存渠道配置'], ['channels.accounts.create', '创建渠道账号'], ['channels.accounts.delete', '删除渠道账号'],
      ['channels.account.bindSecretary', '绑定渠道账号的秘书'], ['channels.auth.action', '管理渠道认证'],
      ['channels.pairing.manage', '管理渠道配对'], ['channels.bindings.set', '设置渠道绑定'],
      ['channels.bindings.upsert', '更新渠道绑定'], ['channels.bindings.remove', '移除渠道绑定'],
    ],
  }),
  ...entries('channelsAndPlugins', 'host', {
    read: [['plugins.inventory', '查看插件清单'], ['plugins.list', '列出插件']],
    high: [['plugins.setEnabled', '启用或停用插件'], ['plugins.rollback', '回滚插件']],
  }),
  ...entries('channelsAndPlugins', 'core', {
    read: [['hostMcp.status', '查看宿主 MCP 状态']],
    high: [['hostMcp.reload', '重载宿主 MCP']],
  }),
  ...entries('channelsAndPlugins', 'market', {
    read: [['market.list', '查看市场目录'], ['market.adopted.list', '查看已安装的市场资源'], ['market.preview', '预览市场资源安装']],
    high: [['market.install', '安装市场资源']],
  }),
]);

export const secretaryActionDenied = (action: string) =>
  forbidden('Action is not permitted for secretary invocation.', { code: 'SECRETARY_ACTION_DENIED', action });

const historianActionPrefixes = ['groups.historian.', 'historian.', 'echoes.historian.', 'echoes.knowledge.'];

function secretaryActionAvailable(action: string, historianMode?: HistorianFeatureMode) {
  return isHistorianFeatureEnabled(historianMode) || !historianActionPrefixes.some(prefix => action.startsWith(prefix));
}

export function isSecretaryApprovalVisible(approval: SecretaryApproval, historianMode?: HistorianFeatureMode) {
  const action = approval.kind === 'governed-action' ? approval.governedAction?.action : undefined;
  return approval.status !== 'pending' || !action || secretaryActionAvailable(action, historianMode);
}

export function listSecretaryActions(
  config: SecretaryConfig, { domain, query }: SecretaryToolInput<'list_hikoo_actions'>, isChief: boolean, historianMode?: HistorianFeatureMode,
) {
  const permissions = resolveSecretaryPermissions(config), needle = query?.trim().toLowerCase();
  if (!isChief) for (const key of CHIEF_ONLY_DOMAINS) permissions[key] = false;
  const actions = [...ACTION_REGISTRY.values()].filter(row =>
    secretaryActionAvailable(row.action, historianMode) && permissions[row.domain] &&
    (isChief || row.scope !== 'chief') && (!domain || row.domain === domain) &&
    (!needle || row.action.toLowerCase().includes(needle) || row.title.toLowerCase().includes(needle)));
  return {
    permissions,
    enabledDomains: SECRETARY_PERMISSION_DOMAINS.filter(key => permissions[key]),
    disabledDomains: SECRETARY_PERMISSION_DOMAINS.filter(key => !permissions[key]),
    actions: actions.map(({ action, domain, level, title }) => ({ action, domain, level, title })),
  };
}

export function requireSecretaryAction(config: SecretaryConfig, name: string, isChief: boolean, params: Params, historianMode?: HistorianFeatureMode) {
  const action = ACTION_REGISTRY.get(name);
  if (!action || !secretaryActionAvailable(name, historianMode) ||
      ((name === 'plugins.setEnabled' || name === 'plugins.rollback') && params.id === PLUGIN_ID)) {
    throw secretaryActionDenied(name);
  }
  if (!isChief && action.scope === 'chief') throw chiefSecretaryRequired(name);
  requireSecretaryPermission(config, action.domain);
  if (name === 'relay.send' && ['model', 'reasoningEffort', 'contextWindowTokens'].some(key => Object.hasOwn(params, key)))
    return { ...action, level: 'high' } satisfies SecretaryAction;
  if (name === 'listPrefs.set' && typeof params.key === 'string' && params.key.startsWith('group:') && typeof params.archived === 'boolean')
    return { ...action, level: 'high' } satisfies SecretaryAction;
  if (name === 'listPrefs.setMany' && Array.isArray(params.items) && params.items.length &&
      params.items.every(item => item && typeof item === 'object' && typeof item.pinned === 'boolean' && item.archived === undefined))
    return { ...action, level: 'routine' } satisfies SecretaryAction;
  return action;
}

export function needsActionApproval(config: SecretaryConfig, { action, level }: SecretaryAction) {
  if (FORCED_HUMAN_APPROVAL_ACTIONS.has(action)) return true;
  const mode = resolveApprovalMode(config);
  return level === 'routine' ? mode === 'manual' : level === 'high' && mode !== 'auto-all';
}

export function assertCurrentActionApproval(config: SecretaryConfig, action: SecretaryAction, approvalId?: string) {
  if (!approvalId && needsActionApproval(config, action))
    throw failedPrecondition('秘书的审批模式已变更，此操作需要用户审批，请重新发起。');
}

export function requireCreateGroupWorkspaceAccess(config: SecretaryConfig, input: { workspace?: unknown; repos?: unknown }) {
  const registersRepos = Array.isArray(input.repos) && input.repos.length > 0;
  if (input.workspace === undefined && !registersRepos) return;
  requireSecretaryPermission(config, 'workspaceAndRepos');
}

const feedbackSubmitParamsSchema = z.strictObject({
  category: z.enum(FEEDBACK_CATEGORIES),
  description: nonEmptyStringSchema,
  originPageId: z.enum([...SHELL_BOOKMARK_PAGE_IDS, 'catalog', 'unknown']).optional(),
  includeDiagnostics: z.boolean().optional(),
  publishPublicIssue: z.boolean().optional(),
  idempotencyKey: nonEmptyStringSchema.optional(),
});
const openExternalParamsSchema = z.strictObject({ url: z.string() });

export function assertSecretaryDispatchTarget(actorId: string, targetId: string) {
  if (actorId === targetId)
    throw invalidArgument('不能对自身执行跨秘书交办或读取。', { code: 'SECRETARY_SELF_TARGET' });
}

export function actionParams({ action, fixedParams }: SecretaryAction, params: Params, secretaryId: string, isChief: boolean): Params {
  if (action === 'secretary.dispatch' || action === 'secretary.chat.list') {
    const input = action === 'secretary.dispatch' ? parseWithSchema(secretaryDispatchInputSchema, params, action)
      : parseWithSchema(secretaryChatListInputSchema, params, action);
    assertSecretaryDispatchTarget(secretaryId, input.secretaryId);
    return input;
  }
  if (action === 'feedback.submit') {
    const { contact, attachments, ...feedback } = params;
    if (contact !== undefined || attachments !== undefined) throw invalidArgument('feedback.submit does not accept contact or attachments.');
    return parseWithSchema(feedbackSubmitParamsSchema, feedback, action);
  }
  if (action === 'shell.openExternal') {
    const { url } = parseWithSchema(openExternalParamsSchema, params, action);
    return { url: parseExternalHttpUrl(url) };
  }
  if (action === 'self.configure') {
    const { secretaryId: targetId, ...settings } = params;
    if (targetId !== undefined && targetId !== secretaryId) throw chiefSecretaryRequired(action);
    if (Object.keys(settings).some(key => Object.hasOwn(secretarySettingsSchema.shape, key) && !Object.hasOwn(secretarySelfSettingsSchema.shape, key))) {
      throw secretaryMetaLocked();
    }
    return parseWithSchema(secretarySelfSettingsSchema, settings, action);
  }
  if (action === 'secretary.configure' && params.secretaryId === secretaryId &&
      ['permissionMode', 'permissions', 'approvalMode', 'autonomousGroupControl'].some(key => params[key] !== undefined))
    throw secretaryMetaLocked();
  if (action === 'secretary.setGroups') return { ...params, secretaryId: isChief && params.secretaryId !== undefined ? params.secretaryId : secretaryId };
  if (action === 'groups.create') {
    const group = object(params.group, 'group');
    if (!isChief && group.leadFullControl !== undefined) throw secretaryActionDenied(action);
    return { ...params, group: { ...group, secretaryId: isChief && group.secretaryId !== undefined ? group.secretaryId : secretaryId } };
  }
  if (action === 'market.install') {
    const { id, version, commit, previewId } = params;
    if (typeof previewId !== 'string' || !/^[a-f0-9]{64}$/.test(previewId))
      throw invalidArgument('market.install requires a 64-character lowercase hex previewId. Call market.preview first to obtain it.');
    if (typeof id !== 'string' || !/^[^/\s\p{Cc}]+\/[^/\s\p{Cc}]+$/u.test(id))
      throw invalidArgument('market.install requires an id in <category>/<slug> format without whitespace or control characters.');
    if (typeof version !== 'string' || !/^[^\s\p{Cc}]+$/u.test(version))
      throw invalidArgument('market.install requires a non-empty version without whitespace or control characters.');
    if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit))
      throw invalidArgument('market.install requires a 40-character lowercase hex commit.');
  }
  return fixedParams ? { ...params, ...fixedParams } : params;
}

export type AfterSecretaryReceipt = (cleanup: () => Promise<void>) => void;
export type SecretaryActionContext = { secretaryId: string; author: SecretaryAuthor; isChief: boolean; approvalId?: string;
  afterReceipt?: AfterSecretaryReceipt;
  idleScopeWorkspaceId?: string; patrol?: boolean };

export function assertManagedGroup<T extends Pick<Project, 'group'>>(
  secretaryId: string, project: T, isChief = false, action?: string, patrol = false,
): T {
  if (patrol && project.group.secretaryId !== secretaryId) throw forbidden('Patrol is limited to the primary secretary.');
  const allowed = action === 'groups.delete' ? project.group.secretaryId === secretaryId : hasGroupSecretary(project.group, secretaryId);
  if (!isChief && !allowed) {
    throw action ? chiefSecretaryRequired(action)
      : forbidden('This project group is not assigned to this secretary.', { code: 'CHIEF_SECRETARY_REQUIRED' });
  }
  return project;
}

export function assertIdleScope(idleScopeWorkspaceId: string | undefined, workspaceId: string) {
  if (idleScopeWorkspaceId && idleScopeWorkspaceId !== workspaceId) throw forbidden('Idle checks are scoped to the triggering group.');
}

export function assertSecretaryBindingScope(
  idleScopeWorkspaceId: string, current: { managedGroupIds: string[]; coManagedGroupIds: string[] },
  { workspaceIds, coWorkspaceIds }: SecretaryGroupBindings,
) {
  const primary = new Set(workspaceIds);
  const coManaged = (coWorkspaceIds ?? current.coManagedGroupIds).filter(workspaceId => !primary.has(workspaceId));
  for (const [before, after] of [[new Set(current.managedGroupIds), primary], [new Set(current.coManagedGroupIds), new Set(coManaged)]]) {
    for (const workspaceId of new Set([...before, ...after])) {
      if (before.has(workspaceId) !== after.has(workspaceId)) assertIdleScope(idleScopeWorkspaceId, workspaceId);
    }
  }
}

export function requireGroupActionMember(project: Project, memberId: string) {
  const member = project.group.members.find(row => row.id === memberId);
  if (!member) throw notFound('Member not found.', { code: 'MEMBER_NOT_FOUND' });
  if (!isActiveGroup(project)) throw forbidden('Group member control requires an active, unarchived project group.');
  if (member.disabled === true) throw forbidden('Group member control requires an enabled member in an active, unarchived group.');
  return member;
}

export async function assertActionWorkspace(store: GroupStore, action: SecretaryAction, params: Params, context: SecretaryActionContext) {
  const { domain, target, method } = action;
  const { idleScopeWorkspaceId } = context;
  if (target !== 'local') return;
  if (idleScopeWorkspaceId) {
    if (method === 'groups.create') {
      assertIdleScope(idleScopeWorkspaceId, typeof params.workspaceId === 'string' ? params.workspaceId : '');
      return;
    }
    if (method === 'secretary.setGroups' ||
        ((method === 'secretary.create' || method === 'secretary.configure') && params.groupBindings !== undefined)) {
      const bindings = parseWithSchema(secretarySettingsSchema.shape.groupBindings.unwrap(),
        method === 'secretary.setGroups' ? params : params.groupBindings, method);
      const current = method === 'secretary.create' ? { managedGroupIds: [], coManagedGroupIds: [] }
        : await store.secretaryGroupBindings(id(params.secretaryId));
      assertSecretaryBindingScope(idleScopeWorkspaceId, current, bindings);
      return;
    }
  }
  if ((domain !== 'groupOperations' && domain !== 'knowledgeAndArchive') || method === 'groups.create') return;
  const scopedWrite = !context.isChief && ['historian.knowledge.save', 'historian.jobs.start', 'historian.jobs.saveDraft', 'groups.historian.run'].includes(method);
  if (scopedWrite && (params.workspaceId === undefined || params.tier === 'global' || params.targetTier === 'global' || params.scope === 'global'))
    throw chiefSecretaryRequired(action.action);
  if (params.workspaceId === undefined) return;
  const workspaceId = id(params.workspaceId);
  assertIdleScope(idleScopeWorkspaceId, workspaceId);
  // Relay threads live in registered workspaces that cannot contain a project group.
  if (method.startsWith('relay.') && context.isChief && !idleScopeWorkspaceId) {
    await store.location(workspaceId);
    return;
  }
  return assertManagedGroup(context.secretaryId, await store.project(workspaceId), context.isChief, action.action, context.patrol);
}

const sensitiveKey = /(?:secrets?|secret[_-]?key|token|password|api[_-]?key|credentials?|authorization|cookies?|private[_-]?key|proxy[_-]?(?:username|auth)|pasted[_-]?auth)$|^(?:auth|key)$/i;
const redactedValue = '[REDACTED]';

function hasSecretValue(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0;
  return value !== null && typeof value === 'object' && Object.values(value).some(hasSecretValue);
}

function redactUrlParams(params: URLSearchParams) {
  const keys = [...params].filter(([key, item]) => item && (sensitiveKey.test(key) || /^sig$/i.test(key)));
  for (const [key] of keys) params.set(key, redactedValue);
  return keys.length > 0;
}

function redactedUrl(value: string) {
  if (!value.includes('://')) return;
  let url: URL;
  try { url = new URL(value.trim()); } catch { return; }
  const queryRedacted = redactUrlParams(url.searchParams);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const fragmentRedacted = redactUrlParams(fragment);
  if (!url.username && !url.password && !queryRedacted && !fragmentRedacted) return;
  url.username = url.password = '';
  if (fragmentRedacted) url.hash = fragment.toString();
  return url.toString();
}

export function redactSecretaryAction(input: unknown) {
  let redacted = false;
  function visit(value: unknown, key = ''): unknown {
    if (sensitiveKey.test(key) && hasSecretValue(value)) {
      redacted = true;
      return redactedValue;
    }
    if (typeof value === 'string') {
      const safeUrl = redactedUrl(value);
      if (safeUrl !== undefined) redacted = true;
      return safeUrl ?? value;
    }
    if (Array.isArray(value)) return value.map(item => visit(item));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, visit(item, name)]));
    }
    return value;
  }
  const sanitized = visit(input);
  return { sanitized, redacted };
}

export function governedActionDraft({ domain, action, level }: SecretaryAction & { level: 'routine' | 'high' }, params: Params): GovernedActionDraft {
  const { sanitized, redacted } = redactSecretaryAction(params);
  return {
    domain, action, level, paramsPreview: JSON.stringify(sanitized, null, 2),
    ...(redacted ? { hasEphemeralSecret: true } : { params }),
  };
}

export type LocalSecretaryActionCaller = (action: SecretaryAction, params: Params, context: SecretaryActionContext) => unknown;
export interface SecretaryActionServices {
  host: PluginHostBridge;
  configureSelf: (settings: SecretarySettings) => Promise<unknown>;
  callLocal: LocalSecretaryActionCaller;
}

export async function executeSecretaryAction(services: SecretaryActionServices, action: SecretaryAction, params: Params, context: SecretaryActionContext) {
  const { target, method } = action;
  if (target === 'self') return services.configureSelf(parseWithSchema(secretarySelfSettingsSchema, params, action.action));
  if (target === 'local') return services.callLocal(action, params, context);
  if (target === 'market') return services.host.callCapability(MARKET_CAPABILITY, method, params, { pluginId: MARKET_PLUGIN_ID });
  // Preserve the caller so the daemon waits for the approval or audit write before relaunching.
  if (method === 'app.restart') return services.host.callCapability('hikoo.core', method, params);
  const { approvalId } = context;
  if (action.action === 'feedback.submit' && params.idempotencyKey === undefined) {
    params = { ...params, idempotencyKey: (typeof approvalId === 'string' && approvalId.trim()) || randomUUID() };
  }
  const rpcMethod = action.action === 'ui.skills.save' && params.id === undefined ? 'ui.skills.import' : method;
  return services.host.callCapability('hikoo.core', 'secretary.delegate',
    target === 'host' || target === 'core' ? { target, method, params } : { target: 'plugin', pluginId: target, method: rpcMethod, params });
}
