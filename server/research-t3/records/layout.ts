export interface LayoutEntry {
  path: string;
  kind: "file" | "directory";
  description: string;
}

export const PROJECT_LAYOUT: readonly LayoutEntry[] = [
  { path: "AGENTS.md", kind: "file", description: "Instructions for agents working in this research project." },
  { path: "RESEARCH.md", kind: "file", description: "The research question, hypotheses, plan and current state." },
  { path: "memory", kind: "directory", description: "Notes that should carry over between research runs." },
  { path: "papers", kind: "directory", description: "Papers and reading notes." },
  { path: "src", kind: "directory", description: "Research source code." },
  { path: "experiments", kind: "directory", description: "One folder per experiment, with its reproducibility manifest." },
  { path: "configs", kind: "directory", description: "Run and training configuration files." },
  { path: "results", kind: "directory", description: "Result tables, figures and evaluation outputs." },
  { path: "logs", kind: "directory", description: "Run logs." },
  { path: "checkpoints", kind: "directory", description: "Model checkpoints." },
  { path: "handoffs", kind: "directory", description: "Notes for passing work to another agent or thread." },
  { path: "reports", kind: "directory", description: "Written reports." },
];
