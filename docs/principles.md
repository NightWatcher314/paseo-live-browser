# Live Browser design principles

Design directions set by the project owner. A new principle is restated in one sentence and written only after the owner confirms it; none is derived from the implementation. The entries below were confirmed on 2026-12-19.

## 1. A browser starts only when a tool is used

Until an agent calls a browser tool, the bridge answers MCP discovery and listing itself. Opening an agent never starts a browser.

## 2. Input is never replayed onto a changed page

Input meant for a page that has since changed is dropped. Actions already performed are not repeated.

## 3. What a person types during manual control stays out of the agent's model

While a person has control, their input, including passwords, does not enter the agent's model session.
