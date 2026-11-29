/**
 * 逐段白话的全局调度：全页同时在飞的请求 ≤ 2（一屏多段同时进视口也不会一齐打后端），
 * 以及「今日额度已用完」的全局状态（用完后所有段都不再请求，提示只出现一次）。
 */
import { useSyncExternalStore } from "react";

export const MAX_CONCURRENT = 2;

export class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

interface Task {
  run: () => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

let running = 0;
let generation = 0;
const waiting: Task[] = [];

function pump() {
  while (running < MAX_CONCURRENT && waiting.length > 0) {
    const task = waiting.shift()!;
    const gen = generation;
    running++;
    // new Promise 包一层：run 同步抛错也走 reject，不会让 running 卡住
    new Promise((r) => r(task.run()))
      .then(task.resolve, task.reject)
      .finally(() => {
        if (gen !== generation) return; // 测试里重置过，旧任务不再记账
        running--;
        pump();
      });
  }
}

/**
 * 排队执行 run。cancel() 只能撤掉尚未开始的任务（滚出视口的段落不再占名额）；
 * 已经发出的请求让它跑完——结果进了服务端缓存，回来时命中免费。
 */
export function schedule<T>(run: () => Promise<T>): { promise: Promise<T>; cancel: () => void } {
  let task!: Task;
  const promise = new Promise<T>((resolve, reject) => {
    task = { run, resolve: resolve as (v: unknown) => void, reject };
  });
  waiting.push(task);
  pump();
  return {
    promise,
    cancel: () => {
      const i = waiting.indexOf(task);
      if (i >= 0) {
        waiting.splice(i, 1);
        task.reject(new CancelledError());
      }
    },
  };
}

// ---- 额度用尽（按身份记：游客用完后登录，额度是另一份） ----

let exhaustedFor: string | null = null;
let noticeClaimedFor: string | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function markQuotaExhausted(identity: string) {
  if (exhaustedFor === identity) return;
  exhaustedFor = identity;
  emit();
}

/** 第一个撞上额度的段落认领提示；之后同一身份再调用返回 false。 */
export function claimQuotaNotice(identity: string): boolean {
  if (noticeClaimedFor === identity) return false;
  noticeClaimedFor = identity;
  return true;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useQuotaExhausted(identity: string): boolean {
  return useSyncExternalStore(subscribe, () => exhaustedFor === identity);
}

/** 测试用：清空队列与额度状态。 */
export function __resetVernacularQueue() {
  generation++;
  running = 0;
  waiting.length = 0;
  exhaustedFor = null;
  noticeClaimedFor = null;
  emit();
}

/** 测试用：当前在飞的请求数。 */
export function __runningCount() {
  return running;
}
