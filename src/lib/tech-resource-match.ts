const TECH_SEARCH_ALIASES: Record<string, string> = {
  HTML: "前端",
  CSS: "前端",
  "Tailwind CSS": "前端",
  JavaScript: "JavaScript",
  TypeScript: "TypeScript",
  React: "React",
  "Next.js": "Next.js",
  Vue: "Vue",
  "Node.js": "Node",
  Java: "Java",
  Spring: "Java",
  "Spring Boot": "Java",
  Python: "Python",
  FastAPI: "Python",
  PyTorch: "AI",
  "Hugging Face": "AI",
  LangChain: "AI",
  LLM: "AI",
  Prompt: "AI",
  RAG: "AI",
  Agent: "Agent",
  "C++": "C++",
  C: "C++",
  Go: "Go",
  Docker: "Docker",
  Kubernetes: "Linux",
  Linux: "Linux",
  Git: "Git",
  MySQL: "SQL",
  PostgreSQL: "SQL",
  Redis: "后端",
  Playwright: "测试",
  算法: "算法",
  ICPC: "算法",
};

/**
 * Resolves a career tech-stack capsule label into a resource search keyword.
 */
export function techStackToSearchQuery(technology: string): string {
  const trimmed = technology.trim();
  if (!trimmed) return "";
  return TECH_SEARCH_ALIASES[trimmed] ?? trimmed;
}

export function buildRoadmapResourcesHref(technology: string): string {
  const query = techStackToSearchQuery(technology);
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  params.set("from", "roadmap");
  params.set("tech", technology.trim());
  return `/resources?${params.toString()}`;
}
