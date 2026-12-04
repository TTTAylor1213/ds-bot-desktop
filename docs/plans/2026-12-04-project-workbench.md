# Project workbench V1

A project binds a sidebar entry to a local working folder and a shared memory. The host keys it by the canonical folder path. Ordinary sections still organize Bots and groups separately. Groups inside a project have their own Sessions, settings, tasks and group memory.

- Open a folder from the sidebar. Use the project menu to rename or remove it, or to manage its memory. Removing a project detaches its groups while leaving their folders and history intact. Reopening the same folder restores access to its project memory.
- New groups start in the project folder. Moving a group into a project sets its working folder to that project's folder. The group can still change its folder in settings. Complete in-flight group work before changing its project.
- Duplicate a group to copy its project, members, admin, folder settings, notice, avatar, reply mode and permissions into a fresh Session. The new group shares the project memory and starts with its own history and group memory.
- `bot_remember`, `bot_recall` and `bot_forget` accept `scope: "project"` in a project group. The host selects the scope using group membership. Both DSH and local CLI Bots receive the current resident project memory using the existing prompt pipeline.
- In its own chat, a Main Bot can call `list_bots` without filters to get project IDs. It can use `scope: "project"` with the chosen `projectId` to recall, save, replace, or remove project entries. This is explicit access. Default recall and the conversation prompt still use only the scopes of the current chat.
- The existing memory review can write project entries when a fresh user message confirms a durable project fact, decision, constraint or verification result. It records the confirming group message as the source. A group keeps its own review cursor. Messages preceding a move do not count as project evidence in the destination.
- Personal memory holds reusable knowledge for a Bot's role, and team memory holds knowledge that applies to the whole team across projects. The review leaves project-specific facts from direct chats out of both. Formal project rules are maintained in the project files.
