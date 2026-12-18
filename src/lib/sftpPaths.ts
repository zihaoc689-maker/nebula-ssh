export function joinLocalPath(base: string, name: string): string {
  const sep = base.includes("\\") ? "\\" : "/";
  return base.endsWith(sep) ? `${base}${name}` : `${base}${sep}${name}`;
}

export function parentLocalPath(path: string): string {
  if (!path) return path;
  if (path === "/") return "/";
  if (/^[A-Za-z]:[\\/]?$/.test(path)) {
    return `${path.slice(0, 2)}\\`;
  }
  const normalized = path.replace(/[\\/]+$/, "");
  if (!normalized) {
    return "/";
  }
  const sepIdx = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  if (sepIdx < 0) return path;
  if (sepIdx === 0) {
    return normalized[0] === "/" ? "/" : path;
  }
  const parent = normalized.slice(0, sepIdx);
  if (/^[A-Za-z]:$/.test(parent)) {
    return `${parent}\\`;
  }
  if (parent === "\\") {
    return path;
  }
  return parent;
}

export function joinRemotePath(base: string, name: string): string {
  if (base === "/") return `/${name}`;
  return `${base.replace(/\/+$/, "")}/${name}`;
}

export function parentRemotePath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}
