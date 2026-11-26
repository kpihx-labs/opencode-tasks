import { formatTaskShow, listTasks } from "../cli/list.js";
import { cancelTaskRunByName, pauseTask, resumeTask } from "../cli/cancel.js";
import { runDoctor, showRuns, showStatus } from "../cli/manage.js";

/**
 * OpenCode 2 Slash Command Registration for Scheduled Tasks (`/tasks`).
 *
 * Uses V2 `ctx.command.transform(editor => editor.add(...))`.
 * `/loop` is permanently purged: continuity relies on OpenCode's native
 * dynamic `/goal` judge instead of static repeated loop prompts.
 */
export async function registerTasksCommands(ctx: any): Promise<void> {
  if (!ctx?.command?.transform) return;

  await ctx.command.transform((editor: any) => {
    editor.add({
      name: "tasks",
      description: "Manage scheduled tasks [list|show <name>|pause <name>|resume <name>|cancel <name>|runs|status|doctor]",
      async execute(input: any) {
        const raw = String(input?.prompt?.text ?? "").trim();
        const [sub = "list", ...rest] = raw.split(/\s+/).filter(Boolean);
        const name = rest[0] ?? "";

        let output: string;
        switch (sub.toLowerCase()) {
          case "list":
          case "ls":
            output = listTasks({ limit: 25 });
            break;
          case "show":
          case "info":
          case "summary":
            output = name ? formatTaskShow(name) : "Usage: /tasks show <name>";
            break;
          case "pause":
          case "disable":
            output = name ? (await pauseTask(name, { reason: "Paused via /tasks" })).message : "Usage: /tasks pause <name>";
            break;
          case "resume":
          case "enable":
            output = name ? (await resumeTask(name, { reason: "Resumed via /tasks" })).message : "Usage: /tasks resume <name>";
            break;
          case "cancel":
            output = name ? (await cancelTaskRunByName(name)).message : "Usage: /tasks cancel <name>";
            break;
          case "runs":
          case "history":
            output = showRuns({ taskName: name || undefined, limit: 15 });
            break;
          case "status":
            output = showStatus("text");
            break;
          case "doctor":
            output = runDoctor({ fix: false }).output;
            break;
          default:
            output = [
              "Usage: /tasks <list|show <name>|pause <name>|resume <name>|cancel <name>|runs|status|doctor>",
              "",
              listTasks({ limit: 25 }),
            ].join("\n");
            break;
        }

        if (ctx?.session?.synthetic && input?.sessionID) {
          await ctx.session.synthetic({
            sessionID: input.sessionID,
            text: output,
            description: `Tasks: ${sub}`,
            resume: false,
          });
        }
      },
    });
  });
}
