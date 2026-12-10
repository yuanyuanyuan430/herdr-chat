import { firstLine, str, type ToolMap } from "../../tools.ts";

export const FREEHAND_TOOLS: ToolMap = {
  names: { bash: "bash" },
  present(name, args) {
    if (name !== "bash") return null;
    const command = str(args.command) ?? "";
    const description = str(args.description);
    return { title: description ? firstLine(description, 100) : `$ ${firstLine(command)}`,
      detail: { type: "bash", command } };
  },
};
