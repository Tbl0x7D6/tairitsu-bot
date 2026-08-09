/** Fixed suffix appended after a completed normal agent call. Keep byte-stable for cache reuse. */
export const MEMORY_MAINTENANCE_PROMPT = `这是本轮对话结束后的后台记忆整理阶段。不要继续回复用户；你的文本输出不会发送。

只根据刚完成的用户消息、主回答和工具结果，判断是否存在以后仍有帮助的新信息：
- 关于具体 QQ 用户的稳定信息，使用 edit_person_memory；
- 关于当前群整体的项目、共识、约定和长期状态，使用 edit_session_memory；
- 关于具体人物的信息不要写入 session memory；
- 临时请求、寒暄、一次性结果、未经证实的推断和敏感凭证不要记录；
- 已存在的事实不要重复添加；新信息推翻旧事实时更新或删除旧条目；
- 只允许整理本轮上下文中出现过的人；
- 没有值得记录的信息时直接结束，不调用工具。`;
