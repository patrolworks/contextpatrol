import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { query } from "@contextpatrol/core";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop();
});
const cleanup = (stop: () => Promise<void> | void) => {
  cleanups.push(stop);
};

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "contextpatrol-go-rust-"));
  cleanup(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}

test("Go imports and local package graph edges", async () => {
  const root = await fixture({
    "go.mod": "module example.com/myproject\n\ngo 1.22\n",
    "main.go": `package main

import (
  "fmt"
  "example.com/myproject/pkg/util"
)

func main() {
  fmt.Println(util.Hello())
}
`,
    "pkg/util/util.go": `package util

func Hello() string {
  return "hello"
}
`,
    "pkg/consumer/consumer.go": `package consumer

import "github.com/foreign/util"

`,
  });

  const response = await query({
    protocolVersion: "1.0",
    root,
    task: "util hello",
    profile: "overview",
  });

  expect(response.signals.includes("go"), "signals should include go").toBeTruthy();
  expect(
    response.graph.edges.some((e) => e.from === "main.go" && e.to === "pkg/util/util.go" && e.kind === "imports"),
    "should create imports edge from main.go to pkg/util/util.go",
  ).toBeTruthy();
  expect(
    !response.graph.edges.some((e) => e.from === "pkg/consumer/consumer.go" && e.to === "pkg/util/util.go"),
    "external Go imports must not be invented as local edges",
  ).toBeTruthy();
});

test("Rust use declarations and mod item graph edges", async () => {
  const root = await fixture({
    "Cargo.toml": '[package]\nname = "myrust"\nversion = "0.1.0"\n',
    "src/main.rs": `mod helper;
use crate::helper::greet;

fn main() {
  greet();
}
`,
    "src/helper.rs": `pub fn greet() {
  println!("hello");
}
`,
    "src/nested/mod.rs": "pub mod child;\npub mod sibling;\n",
    "src/nested/child.rs": "use super::sibling::value;\n",
    "src/nested/sibling.rs": "pub const value: u8 = 1;\n",
  });

  const response = await query({
    protocolVersion: "1.0",
    root,
    task: "greet helper",
    profile: "overview",
  });

  expect(response.signals.includes("rust"), "signals should include rust").toBeTruthy();
  expect(
    response.graph.edges.some((e) => e.from === "src/main.rs" && e.to === "src/helper.rs" && e.kind === "imports"),
    "should create imports edge from src/main.rs to src/helper.rs",
  ).toBeTruthy();
  expect(
    response.graph.edges.some((e) => e.from === "src/nested/child.rs" && e.to === "src/nested/sibling.rs"),
    "super imports should resolve within the containing Rust module",
  ).toBeTruthy();
});
