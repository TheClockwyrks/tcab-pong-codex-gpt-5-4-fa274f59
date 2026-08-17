import {
  AI_SPEED,
  BALL_MAX_SPEED,
  BALL_RADIUS,
  BALL_SERVE_SPEED,
  COLORS,
  COUNTDOWN_SECONDS,
  DEUCE_MARGIN,
  FIELD_HEIGHT,
  FIELD_WIDTH,
  FIXED_DT,
  MONO_STACK,
  OBSTACLE_HALF_HEIGHT,
  OBSTACLE_HALF_WIDTH,
  PADDLE_HALF_HEIGHT,
  PADDLE_HEIGHT,
  PADDLE_SPEED,
  PADDLE_WIDTH,
  TRAIL_SECONDS,
  WIN_SCORE,
} from "./constants";
import { Rng } from "./rng";

type Screen = "title" | "howto" | "countdown" | "playing" | "paused" | "matchover";
type Mode = "solo" | "versus";
type Side = "left" | "right";
type MenuId = "title" | "pause" | "matchover";
type MenuAction = "solo" | "versus" | "howto" | "resume" | "restart" | "quit" | "playAgain" | "menu";
type KeyState = Record<string, boolean>;

interface PaddleState {
  cy: number;
  vy: number;
}

interface BallState {
  x: number;
  y: number;
  vx: number;
  vy: number;
  spin: number;
  held: boolean;
  trail: Array<{ x: number; y: number; age: number }>;
}

interface ObstaclePose {
  cx: number;
  cy: number;
  theta: number;
}

interface ScoreState {
  p1: number;
  p2: number;
}

interface Snapshot {
  version: 1;
  screen: Screen;
  mode: Mode;
  score: ScoreState;
  winner: Side | null;
  muted: boolean;
  paddles: {
    left: PaddleState;
    right: PaddleState;
  };
  ball: {
    x: number;
    y: number;
    vx: number;
    vy: number;
    speed: number;
    spin: number;
    held: boolean;
  };
  obstacles: ObstaclePose[];
  simTime: number;
}

interface ResetOptions {
  seed?: number;
}

const TITLE_MENU: MenuAction[] = ["solo", "versus", "howto"];
const PAUSE_MENU: MenuAction[] = ["resume", "restart", "quit"];
const MATCHOVER_MENU: MenuAction[] = ["playAgain", "menu"];
const BALL_PUSH_EPSILON = 0.05;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function length(x: number, y: number): number {
  return Math.hypot(x, y);
}

function normalize(x: number, y: number): { x: number; y: number } {
  const len = Math.hypot(x, y) || 1;
  return { x: x / len, y: y / len };
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function obstaclePoseAt(time: number): ObstaclePose[] {
  const offset = 80 * Math.sin((2 * Math.PI * time) / 3.6);
  const theta = ((60 * Math.PI) / 180) * time;
  return [
    { cx: 490, cy: 220 + offset, theta },
    { cx: 790, cy: 500 - offset, theta },
  ];
}

class AudioBank {
  private context: AudioContext | null = null;
  private ready = false;
  private muted = false;

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  unlock(): void {
    if (this.ready) {
      return;
    }
    try {
      this.context = new AudioContext();
      void this.context.resume();
      this.ready = true;
    } catch {
      this.context = null;
      this.ready = false;
    }
  }

  blip(kind: "paddle" | "bounce" | "score"): void {
    if (!this.ready || this.muted || !this.context) {
      return;
    }
    const ctx = this.context;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    const now = ctx.currentTime;
    const presets = {
      paddle: { freq: 540, type: "square" as OscillatorType, dur: 0.05, amp: 0.04 },
      bounce: { freq: 320, type: "triangle" as OscillatorType, dur: 0.04, amp: 0.03 },
      score: { freq: 220, type: "sawtooth" as OscillatorType, dur: 0.16, amp: 0.05 },
    }[kind];

    osc.type = presets.type;
    osc.frequency.setValueAtTime(presets.freq, now);
    osc.frequency.exponentialRampToValueAtTime(
      kind === "score" ? presets.freq * 1.8 : presets.freq * 0.82,
      now + presets.dur,
    );
    gain.gain.setValueAtTime(presets.amp, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + presets.dur);
    osc.start(now);
    osc.stop(now + presets.dur);
  }
}

export class CaromGame {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private root: HTMLElement;
  private rng = new Rng(1);
  private audio = new AudioBank();
  private keyState: KeyState = {};
  private screen: Screen = "title";
  private mode: Mode = "solo";
  private score: ScoreState = { p1: 0, p2: 0 };
  private winner: Side | null = null;
  private paddles = {
    left: { cy: 360, vy: 0 },
    right: { cy: 360, vy: 0 },
  };
  private ball: BallState = {
    x: 640,
    y: 360,
    vx: 0,
    vy: 0,
    spin: 0,
    held: true,
    trail: [],
  };
  private countdown = COUNTDOWN_SECONDS;
  private serveTo: Side = "left";
  private selectedMenu = 0;
  private lastMatchMode: Mode = "solo";
  private simTime = 0;
  private accumulator = 0;
  private lastFrameTime = 0;
  private autoStep = true;
  private debugOverlay = false;
  private muted = false;
  private driverControl = false;
  private aiControl = false;
  private obstacleClock = 0;
  private pausedScreenBefore: Screen = "playing";
  private rallyHits = 0;
  private aiReactionBuffer: number[] = [];

  constructor(root: HTMLElement) {
    this.root = root;
    this.root.innerHTML = "";
    this.canvas = document.createElement("canvas");
    this.canvas.width = FIELD_WIDTH;
    this.canvas.height = FIELD_HEIGHT;
    this.canvas.style.display = "block";
    this.canvas.style.width = "100%";
    this.canvas.style.height = "100%";
    const ctx = this.canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Canvas 2D context unavailable");
    }
    this.ctx = ctx;

    const shell = document.createElement("div");
    shell.style.margin = "0";
    shell.style.width = "100vw";
    shell.style.height = "100vh";
    shell.style.display = "grid";
    shell.style.placeItems = "center";
    shell.style.background =
      "radial-gradient(circle at top, rgba(58, 231, 196, 0.08), transparent 35%), radial-gradient(circle at bottom, rgba(255, 92, 138, 0.07), transparent 38%), #0b0e14";
    shell.style.overflow = "hidden";

    const frame = document.createElement("div");
    frame.style.width = "min(100vw, calc(100vh * 16 / 9))";
    frame.style.height = "min(100vh, calc(100vw * 9 / 16))";
    frame.style.aspectRatio = "16 / 9";
    frame.style.display = "grid";
    frame.style.placeItems = "stretch";
    frame.appendChild(this.canvas);
    shell.appendChild(frame);
    this.root.appendChild(shell);

    document.body.style.margin = "0";
    document.body.style.background = COLORS.bg;
    document.body.style.color = COLORS.text;
    document.body.style.fontFamily = MONO_STACK;
    document.body.style.overflow = "hidden";

    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);

    this.resetState();
    this.installDebugApi();
  }

  start(): void {
    this.lastFrameTime = performance.now();
    requestAnimationFrame(this.frame);
  }

  destroy(): void {
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
  }

  reset(options?: ResetOptions): void {
    if (typeof options?.seed === "number") {
      this.rng.setSeed(options.seed);
    }
    this.autoStep = false;
    this.resetState();
  }

  step(ticks: number): void {
    if (!Number.isInteger(ticks) || ticks < 0) {
      throw new Error("step(ticks) requires a non-negative integer");
    }
    this.autoStep = false;
    if (this.screen === "title" || this.screen === "howto" || this.screen === "matchover") {
      return;
    }
    for (let i = 0; i < ticks; i += 1) {
      this.fixedStep();
    }
  }

  setAutoStep(enabled: boolean): void {
    this.autoStep = enabled;
    this.lastFrameTime = performance.now();
  }

  snapshot(): Snapshot {
    const obstaclePoses = this.getObstacles();
    return {
      version: 1,
      screen: this.screen,
      mode: this.mode,
      score: { ...this.score },
      winner: this.winner,
      muted: this.muted,
      paddles: {
        left: { ...this.paddles.left },
        right: { ...this.paddles.right },
      },
      ball: {
        x: this.ball.x,
        y: this.ball.y,
        vx: this.ball.vx,
        vy: this.ball.vy,
        speed: length(this.ball.vx, this.ball.vy),
        spin: this.ball.spin,
        held: this.ball.held,
      },
      obstacles: obstaclePoses,
      simTime: this.simTime,
    };
  }

  startMatch(mode: Mode): void {
    this.mode = mode;
    this.lastMatchMode = mode;
    this.driverControl = true;
    this.aiControl = false;
    this.beginMatch(mode);
  }

  serve(): void {
    this.driverControl = true;
    if (this.screen === "countdown" || this.screen === "playing") {
      this.holdBall();
      this.launchServe();
      this.screen = "playing";
    }
  }

  setScore(p1: number, p2: number): void {
    this.driverControl = true;
    this.score = { p1, p2 };
  }

  setPaddle(side: Side, state: Partial<PaddleState>): void {
    this.driverControl = true;
    const paddle = this.paddles[side];
    if (typeof state.cy === "number") {
      paddle.cy = clamp(state.cy, PADDLE_HALF_HEIGHT, FIELD_HEIGHT - PADDLE_HALF_HEIGHT);
    }
    if (typeof state.vy === "number") {
      paddle.vy = clamp(state.vy, -PADDLE_SPEED, PADDLE_SPEED);
    }
  }

  setBall(index: number, state: Partial<BallState>): void {
    if (index !== 0) {
      throw new Error("Only ball index 0 exists");
    }
    this.driverControl = true;
    if (typeof state.x === "number") {
      this.ball.x = state.x;
    }
    if (typeof state.y === "number") {
      this.ball.y = state.y;
    }
    if (typeof state.vx === "number") {
      this.ball.vx = state.vx;
      this.ball.held = false;
    }
    if (typeof state.vy === "number") {
      this.ball.vy = state.vy;
      this.ball.held = false;
    }
    if (typeof state.spin === "number") {
      this.ball.spin = clamp(state.spin, -900, 900);
    }
  }

  setAiControl(enabled: boolean): void {
    this.aiControl = enabled && this.mode === "solo";
  }

  setObstacleClock(time: number): void {
    this.driverControl = true;
    this.obstacleClock = time;
  }

  keyDown(code: string): void {
    this.audio.unlock();
    if (this.keyState[code]) {
      return;
    }
    this.keyState[code] = true;
    this.handlePressedKey(code);
  }

  keyUp(code: string): void {
    this.keyState[code] = false;
  }

  press(code: string): void {
    this.keyDown(code);
    this.keyUp(code);
  }

  private resetState(): void {
    this.screen = "title";
    this.mode = "solo";
    this.lastMatchMode = "solo";
    this.score = { p1: 0, p2: 0 };
    this.winner = null;
    this.paddles.left = { cy: 360, vy: 0 };
    this.paddles.right = { cy: 360, vy: 0 };
    this.ball = { x: 640, y: 360, vx: 0, vy: 0, spin: 0, held: true, trail: [] };
    this.countdown = COUNTDOWN_SECONDS;
    this.serveTo = "left";
    this.selectedMenu = 0;
    this.simTime = 0;
    this.accumulator = 0;
    this.driverControl = false;
    this.aiControl = false;
    this.obstacleClock = 0;
    this.rallyHits = 0;
    this.aiReactionBuffer = Array(14).fill(360);
    this.clearKeys();
  }

  private beginMatch(mode: Mode): void {
    this.mode = mode;
    this.lastMatchMode = mode;
    this.score = { p1: 0, p2: 0 };
    this.winner = null;
    this.selectedMenu = 0;
    this.screen = "countdown";
    this.countdown = COUNTDOWN_SECONDS;
    this.serveTo = "left";
    this.simTime = 0;
    this.obstacleClock = 0;
    this.rallyHits = 0;
    this.paddles.left = { cy: 360, vy: 0 };
    this.paddles.right = { cy: 360, vy: 0 };
    this.holdBall();
  }

  private holdBall(): void {
    this.ball.x = 640;
    this.ball.y = 360;
    this.ball.vx = 0;
    this.ball.vy = 0;
    this.ball.spin = 0;
    this.ball.held = true;
    this.ball.trail = [];
  }

  private queueNextServe(receiver: Side): void {
    this.serveTo = receiver;
    this.screen = "countdown";
    this.countdown = COUNTDOWN_SECONDS;
    this.holdBall();
    this.rallyHits = 0;
  }

  private launchServe(): void {
    const angle = (this.rng.range(-30, 30) * Math.PI) / 180;
    const direction = this.serveTo === "left" ? -1 : 1;
    this.ball.vx = Math.cos(angle) * BALL_SERVE_SPEED * direction;
    this.ball.vy = Math.sin(angle) * BALL_SERVE_SPEED;
    this.ball.spin = 0;
    this.ball.held = false;
    this.ball.trail = [];
    this.rallyHits = 0;
  }

  private fixedStep(): void {
    if (this.screen === "paused") {
      return;
    }

    const wasLive = this.screen === "countdown" || this.screen === "playing";
    if (!wasLive) {
      return;
    }

    this.simTime += FIXED_DT;
    this.updatePaddles();
    if (!this.driverControl) {
      this.obstacleClock += FIXED_DT;
    }

    if (this.screen === "countdown") {
      this.countdown = Math.max(0, this.countdown - FIXED_DT);
      if (this.countdown <= 0) {
        this.launchServe();
        this.screen = "playing";
      }
      this.pushTrailPoint();
      return;
    }

    this.applySpin();
    this.ball.x += this.ball.vx * FIXED_DT;
    this.ball.y += this.ball.vy * FIXED_DT;
    this.resolveWallCollisions();
    this.resolvePaddleCollision("left");
    this.resolvePaddleCollision("right");
    this.resolveObstacleCollisions();
    this.pushTrailPoint();
    this.checkGoal();
  }

  private updatePaddles(): void {
    const leftCommand = this.driverControl
      ? this.paddles.left.vy
      : this.axisFromKeys(
          this.mode === "solo" ? ["KeyW", "ArrowUp"] : ["KeyW"],
          this.mode === "solo" ? ["KeyS", "ArrowDown"] : ["KeyS"],
        ) * PADDLE_SPEED;

    this.paddles.left.vy = clamp(leftCommand, -PADDLE_SPEED, PADDLE_SPEED);
    this.paddles.left.cy = clamp(
      this.paddles.left.cy + this.paddles.left.vy * FIXED_DT,
      PADDLE_HALF_HEIGHT,
      FIELD_HEIGHT - PADDLE_HALF_HEIGHT,
    );

    if (this.mode === "solo") {
      if (this.driverControl && !this.aiControl) {
        this.paddles.right.cy = clamp(
          this.paddles.right.cy + this.paddles.right.vy * FIXED_DT,
          PADDLE_HALF_HEIGHT,
          FIELD_HEIGHT - PADDLE_HALF_HEIGHT,
        );
      } else {
        this.updateAiPaddle();
      }
    } else {
      const rightCommand = this.driverControl
        ? this.paddles.right.vy
        : this.axisFromKeys(["ArrowUp"], ["ArrowDown"]) * PADDLE_SPEED;
      this.paddles.right.vy = clamp(rightCommand, -PADDLE_SPEED, PADDLE_SPEED);
      this.paddles.right.cy = clamp(
        this.paddles.right.cy + this.paddles.right.vy * FIXED_DT,
        PADDLE_HALF_HEIGHT,
        FIELD_HEIGHT - PADDLE_HALF_HEIGHT,
      );
    }
  }

  private updateAiPaddle(): void {
    const target =
      this.ball.vx > 0 && !this.ball.held
        ? this.sampleAiTarget(this.ball.y)
        : lerp(this.paddles.right.cy, 360, 0.08);
    const delta = target - this.paddles.right.cy;
    if (Math.abs(delta) <= 10) {
      this.paddles.right.vy = 0;
    } else {
      this.paddles.right.vy = clamp(Math.sign(delta) * AI_SPEED, -AI_SPEED, AI_SPEED);
    }
    this.paddles.right.cy = clamp(
      this.paddles.right.cy + this.paddles.right.vy * FIXED_DT,
      PADDLE_HALF_HEIGHT,
      FIELD_HEIGHT - PADDLE_HALF_HEIGHT,
    );
  }

  private sampleAiTarget(y: number): number {
    this.aiReactionBuffer.push(y);
    const delayed = this.aiReactionBuffer.shift();
    return clamp(delayed ?? y, PADDLE_HALF_HEIGHT, FIELD_HEIGHT - PADDLE_HALF_HEIGHT);
  }

  private applySpin(): void {
    const speed = length(this.ball.vx, this.ball.vy);
    if (speed <= 0.0001) {
      return;
    }
    const dirX = this.ball.vx / speed;
    const dirY = this.ball.vy / speed;
    this.ball.vx += -dirY * this.ball.spin * FIXED_DT;
    this.ball.vy += dirX * this.ball.spin * FIXED_DT;
    this.ball.spin *= Math.pow(0.5, FIXED_DT / 0.8);
  }

  private resolveWallCollisions(): void {
    let bounced = false;
    if (this.ball.y - BALL_RADIUS < 0) {
      this.ball.y = BALL_RADIUS;
      this.ball.vy = Math.abs(this.ball.vy);
      bounced = true;
    } else if (this.ball.y + BALL_RADIUS > FIELD_HEIGHT) {
      this.ball.y = FIELD_HEIGHT - BALL_RADIUS;
      this.ball.vy = -Math.abs(this.ball.vy);
      bounced = true;
    }
    if (bounced) {
      this.audio.blip("bounce");
    }
  }

  private resolvePaddleCollision(side: Side): void {
    const paddle = this.paddles[side];
    const paddleX = side === "left" ? 48 : 1216;
    const nextX = paddleX + PADDLE_WIDTH;
    const left = paddleX;
    const right = nextX;
    const top = paddle.cy - PADDLE_HALF_HEIGHT;
    const bottom = paddle.cy + PADDLE_HALF_HEIGHT;
    const closestX = clamp(this.ball.x, left, right);
    const closestY = clamp(this.ball.y, top, bottom);
    const dx = this.ball.x - closestX;
    const dy = this.ball.y - closestY;
    if (dx * dx + dy * dy > BALL_RADIUS * BALL_RADIUS) {
      return;
    }

    if (side === "left" && this.ball.vx >= 0) {
      return;
    }
    if (side === "right" && this.ball.vx <= 0) {
      return;
    }

    const offset = clamp((this.ball.y - paddle.cy) / PADDLE_HALF_HEIGHT, -1, 1);
    const theta = (offset * 55 * Math.PI) / 180;
    const speed = Math.min(length(this.ball.vx, this.ball.vy) * 1.04, BALL_MAX_SPEED);
    const dir = side === "left" ? 1 : -1;
    this.ball.vx = Math.cos(theta) * speed * dir;
    this.ball.vy = Math.sin(theta) * speed;
    this.ball.spin = clamp(this.ball.spin + paddle.vy * 0.85, -900, 900);
    this.ball.x =
      side === "left"
        ? right + BALL_RADIUS + BALL_PUSH_EPSILON
        : left - BALL_RADIUS - BALL_PUSH_EPSILON;
    this.audio.blip("paddle");
    this.rallyHits += 1;
  }

  private resolveObstacleCollisions(): void {
    const obstacles = this.getObstacles();
    for (const obstacle of obstacles) {
      const cos = Math.cos(obstacle.theta);
      const sin = Math.sin(obstacle.theta);
      const dx = this.ball.x - obstacle.cx;
      const dy = this.ball.y - obstacle.cy;
      const lx = dx * cos + dy * sin;
      const ly = -dx * sin + dy * cos;
      const qx = clamp(lx, -OBSTACLE_HALF_WIDTH, OBSTACLE_HALF_WIDTH);
      const qy = clamp(ly, -OBSTACLE_HALF_HEIGHT, OBSTACLE_HALF_HEIGHT);
      const diffX = lx - qx;
      const diffY = ly - qy;
      const distSq = diffX * diffX + diffY * diffY;
      if (distSq > BALL_RADIUS * BALL_RADIUS) {
        continue;
      }

      let nlx = 0;
      let nly = 0;
      if (distSq > 1e-8) {
        const normal = normalize(diffX, diffY);
        nlx = normal.x;
        nly = normal.y;
      } else {
        const penX = OBSTACLE_HALF_WIDTH - Math.abs(lx);
        const penY = OBSTACLE_HALF_HEIGHT - Math.abs(ly);
        if (penX < penY) {
          nlx = lx >= 0 ? 1 : -1;
        } else {
          nly = ly >= 0 ? 1 : -1;
        }
      }

      const nx = nlx * cos - nly * sin;
      const ny = nlx * sin + nly * cos;
      const dot = this.ball.vx * nx + this.ball.vy * ny;
      if (dot < 0) {
        this.ball.vx -= 2 * dot * nx;
        this.ball.vy -= 2 * dot * ny;
        this.audio.blip("bounce");
      }

      const push = BALL_RADIUS - Math.sqrt(distSq || 0) + BALL_PUSH_EPSILON;
      this.ball.x += nx * push;
      this.ball.y += ny * push;
    }
  }

  private checkGoal(): void {
    if (this.ball.x < 0) {
      this.scorePoint("right");
    } else if (this.ball.x > FIELD_WIDTH) {
      this.scorePoint("left");
    }
  }

  private scorePoint(side: Side): void {
    if (side === "left") {
      this.score.p1 += 1;
      this.queueNextServe("right");
    } else {
      this.score.p2 += 1;
      this.queueNextServe("left");
    }
    this.audio.blip("score");

    const lead = Math.abs(this.score.p1 - this.score.p2);
    const high = Math.max(this.score.p1, this.score.p2);
    if (high >= WIN_SCORE && lead >= DEUCE_MARGIN) {
      this.screen = "matchover";
      this.winner = this.score.p1 > this.score.p2 ? "left" : "right";
      this.selectedMenu = 0;
      this.driverControl = false;
      this.aiControl = false;
    }
  }

  private getObstacles(): ObstaclePose[] {
    return obstaclePoseAt(this.obstacleClock);
  }

  private pushTrailPoint(): void {
    this.ball.trail.push({ x: this.ball.x, y: this.ball.y, age: 0 });
    const maxPoints = Math.ceil(TRAIL_SECONDS / FIXED_DT) + 2;
    for (const point of this.ball.trail) {
      point.age += FIXED_DT;
    }
    this.ball.trail = this.ball.trail
      .filter((point) => point.age <= TRAIL_SECONDS)
      .slice(-maxPoints);
  }

  private axisFromKeys(negative: string[], positive: string[]): number {
    const up = negative.some((code) => this.keyState[code]);
    const down = positive.some((code) => this.keyState[code]);
    if (up === down) {
      return 0;
    }
    return up ? -1 : 1;
  }

  private handlePressedKey(code: string): void {
    if (code === "KeyM") {
      this.muted = !this.muted;
      this.audio.setMuted(this.muted);
      return;
    }
    if (code === "Backquote") {
      this.debugOverlay = !this.debugOverlay;
      return;
    }

    if (this.screen === "title") {
      this.handleMenuKey(code, "title");
      return;
    }
    if (this.screen === "howto") {
      if (code === "Escape" || code === "Enter" || code === "Space") {
        this.screen = "title";
      }
      return;
    }
    if (this.screen === "paused") {
      if (code === "Escape" || code === "KeyP") {
        this.resumeFromPause();
        return;
      }
      this.handleMenuKey(code, "pause");
      return;
    }
    if (this.screen === "matchover") {
      if (code === "Escape") {
        this.screen = "title";
        this.selectedMenu = 0;
        return;
      }
      this.handleMenuKey(code, "matchover");
      return;
    }
    if ((this.screen === "countdown" || this.screen === "playing") && (code === "Escape" || code === "KeyP")) {
      this.pauseMatch();
    }
  }

  private handleMenuKey(code: string, menu: MenuId): void {
    const options = menu === "title" ? TITLE_MENU : menu === "pause" ? PAUSE_MENU : MATCHOVER_MENU;
    if (code === "ArrowUp" || code === "KeyW") {
      this.selectedMenu = (this.selectedMenu + options.length - 1) % options.length;
    } else if (code === "ArrowDown" || code === "KeyS") {
      this.selectedMenu = (this.selectedMenu + 1) % options.length;
    } else if (code === "Enter" || code === "Space") {
      this.activateMenu(options[this.selectedMenu]);
    } else if (code === "Escape") {
      if (menu === "pause") {
        this.resumeFromPause();
      } else if (menu === "matchover") {
        this.screen = "title";
        this.selectedMenu = 0;
      }
    }
  }

  private activateMenu(action: MenuAction): void {
    switch (action) {
      case "solo":
        this.driverControl = false;
        this.aiControl = false;
        this.beginMatch("solo");
        break;
      case "versus":
        this.driverControl = false;
        this.aiControl = false;
        this.beginMatch("versus");
        break;
      case "howto":
        this.screen = "howto";
        break;
      case "resume":
        this.resumeFromPause();
        break;
      case "restart":
        this.beginMatch(this.mode);
        break;
      case "quit":
      case "menu":
        this.screen = "title";
        this.selectedMenu = 0;
        this.driverControl = false;
        this.aiControl = false;
        break;
      case "playAgain":
        this.beginMatch(this.lastMatchMode);
        break;
    }
  }

  private pauseMatch(): void {
    this.pausedScreenBefore = this.screen;
    this.screen = "paused";
    this.selectedMenu = 0;
  }

  private resumeFromPause(): void {
    this.screen = this.pausedScreenBefore;
    this.selectedMenu = 0;
  }

  private clearKeys(): void {
    this.keyState = {};
  }

  private onBlur = (): void => {
    this.clearKeys();
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    if ([
      "ArrowUp",
      "ArrowDown",
      "Space",
      "Escape",
      "KeyW",
      "KeyS",
      "KeyP",
      "KeyM",
      "Enter",
      "Backquote",
    ].includes(event.code)) {
      event.preventDefault();
    }
    this.keyDown(event.code);
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    this.keyUp(event.code);
  };

  private frame = (now: number): void => {
    const elapsed = Math.min(0.1, (now - this.lastFrameTime) / 1000);
    this.lastFrameTime = now;
    if (this.autoStep) {
      this.accumulator += elapsed;
      while (this.accumulator >= FIXED_DT) {
        this.fixedStep();
        this.accumulator -= FIXED_DT;
      }
    }
    this.render();
    requestAnimationFrame(this.frame);
  };

  private render(): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, FIELD_WIDTH, FIELD_HEIGHT);
    this.drawBackground();
    this.drawField();
    this.drawHud();

    if (this.screen === "title") {
      this.drawTitleMenu();
    } else if (this.screen === "howto") {
      this.drawHowTo();
    } else if (this.screen === "paused") {
      this.drawPauseMenu();
    } else if (this.screen === "matchover") {
      this.drawMatchOver();
    } else if (this.screen === "countdown") {
      this.drawCountdown();
    }

    if (this.debugOverlay) {
      this.drawDebugOverlay();
    }
  }

  private drawBackground(): void {
    const ctx = this.ctx;
    const gradient = ctx.createLinearGradient(0, 0, 0, FIELD_HEIGHT);
    gradient.addColorStop(0, "#101622");
    gradient.addColorStop(1, COLORS.bg);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, FIELD_WIDTH, FIELD_HEIGHT);

    ctx.globalAlpha = 0.08;
    ctx.fillStyle = COLORS.left;
    ctx.beginPath();
    ctx.arc(240, 140, 200, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = COLORS.right;
    ctx.beginPath();
    ctx.arc(1040, 580, 220, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  private drawField(): void {
    const ctx = this.ctx;
    const obstacles = this.getObstacles();

    ctx.save();
    ctx.strokeStyle = COLORS.net;
    ctx.lineWidth = 4;
    ctx.setLineDash([10, 16]);
    ctx.beginPath();
    ctx.moveTo(640, 48);
    ctx.lineTo(640, FIELD_HEIGHT - 48);
    ctx.stroke();
    ctx.restore();

    for (const obstacle of obstacles) {
      ctx.save();
      ctx.translate(obstacle.cx, obstacle.cy);
      ctx.rotate(obstacle.theta);
      ctx.shadowBlur = 24;
      ctx.shadowColor = COLORS.obstacle;
      ctx.fillStyle = COLORS.obstacle;
      roundedRectPath(
        ctx,
        -OBSTACLE_HALF_WIDTH,
        -OBSTACLE_HALF_HEIGHT,
        OBSTACLE_HALF_WIDTH * 2,
        OBSTACLE_HALF_HEIGHT * 2,
        10,
      );
      ctx.fill();
      ctx.restore();
    }

    this.drawPaddle("left", 48, COLORS.left);
    this.drawPaddle("right", 1216, COLORS.right);
    this.drawBallTrail();
    this.drawBall();
  }

  private drawPaddle(side: Side, x: number, color: string): void {
    const ctx = this.ctx;
    const paddle = this.paddles[side];
    ctx.save();
    ctx.shadowBlur = 26;
    ctx.shadowColor = color;
    ctx.fillStyle = color;
    roundedRectPath(ctx, x, paddle.cy - PADDLE_HALF_HEIGHT, PADDLE_WIDTH, PADDLE_HEIGHT, 8);
    ctx.fill();
    ctx.restore();
  }

  private drawBallTrail(): void {
    const ctx = this.ctx;
    const points = this.ball.trail;
    if (points.length < 2) {
      return;
    }
    ctx.save();
    for (let i = 1; i < points.length; i += 1) {
      const previous = points[i - 1];
      const current = points[i];
      const t = 1 - current.age / TRAIL_SECONDS;
      const width = 2 + t * 10;
      const alpha = Math.max(0, t * 0.7);
      ctx.strokeStyle = `rgba(242, 245, 247, ${alpha})`;
      ctx.lineWidth = width;
      ctx.lineCap = "round";
      ctx.shadowBlur = 18;
      ctx.shadowColor = COLORS.ball;
      ctx.beginPath();
      ctx.moveTo(previous.x, previous.y);
      ctx.lineTo(current.x, current.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawBall(): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.shadowBlur = 24;
    ctx.shadowColor = COLORS.ball;
    ctx.fillStyle = COLORS.ball;
    ctx.beginPath();
    ctx.arc(this.ball.x, this.ball.y, BALL_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawHud(): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = COLORS.text;
    ctx.font = `76px ${MONO_STACK}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(String(this.score.p1), 520, 40);
    ctx.fillText(String(this.score.p2), 760, 40);

    ctx.fillStyle = COLORS.subtext;
    ctx.font = `20px ${MONO_STACK}`;
    ctx.textAlign = "left";
    if (this.screen !== "title" && this.screen !== "howto" && this.screen !== "matchover") {
      ctx.fillText(this.mode.toUpperCase(), 40, 28);
    }

    ctx.textAlign = "right";
    ctx.fillText(this.muted ? "MUTED" : "AUDIO ON", FIELD_WIDTH - 32, 28);
    ctx.restore();
  }

  private drawTitleMenu(): void {
    const ctx = this.ctx;
    this.drawPanel(320, 126, 640, 468);
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillStyle = COLORS.text;
    ctx.font = `82px ${MONO_STACK}`;
    ctx.shadowColor = COLORS.ball;
    ctx.shadowBlur = 20;
    ctx.fillText("CAROM", 640, 180);
    ctx.shadowBlur = 0;
    ctx.fillStyle = COLORS.subtext;
    ctx.font = `28px ${MONO_STACK}`;
    ctx.fillText("NEON PADDLE DUEL", 640, 272);
    this.drawMenuList(
      ["SOLO", "VERSUS", "HOW TO PLAY"],
      this.selectedMenu,
      640,
      374,
      66,
    );
    ctx.fillStyle = COLORS.subtext;
    ctx.font = `18px ${MONO_STACK}`;
    ctx.fillText("UP / DOWN OR W / S TO NAVIGATE", 640, 546);
    ctx.fillText("ENTER OR SPACE TO CONFIRM", 640, 576);
    ctx.restore();
  }

  private drawHowTo(): void {
    const ctx = this.ctx;
    this.drawPanel(170, 90, 940, 540);
    ctx.save();
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = COLORS.text;
    ctx.font = `54px ${MONO_STACK}`;
    ctx.fillText("HOW TO PLAY", 220, 142);
    ctx.font = `24px ${MONO_STACK}`;
    const lines = [
      "CAROM IS A DUEL OF ANGLES. SCORE BY SENDING THE BALL",
      "PAST THE FAR EDGE BEHIND YOUR OPPONENT'S PADDLE.",
      "",
      "LEFT PADDLE: W / S. RIGHT PADDLE: UP / DOWN IN VERSUS.",
      "SOLO USES THE LEFT PADDLE ONLY; THE RIGHT SIDE IS AI.",
      "",
      "SWIPE YOUR PADDLE THROUGH CONTACT TO ADD SPIN.",
      "SPIN CURVES THE SHOT AFTER THE BOUNCE, EVEN AFTER",
      "WALLS AND THE ROTATING MIDFIELD OBSTACLES.",
      "",
      "ESC OR P PAUSES. M TO MUTE. ` TO TOGGLE DEBUG.",
      "",
      "ESC, ENTER, OR SPACE RETURNS TO THE MENU.",
    ];
    let y = 238;
    for (const line of lines) {
      ctx.fillStyle = line ? COLORS.text : COLORS.subtext;
      ctx.fillText(line, 220, y);
      y += 34;
    }
    ctx.restore();
  }

  private drawPauseMenu(): void {
    const ctx = this.ctx;
    this.drawOverlayShade();
    this.drawPanel(430, 185, 420, 350);
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillStyle = COLORS.text;
    ctx.font = `56px ${MONO_STACK}`;
    ctx.fillText("PAUSED", 640, 230);
    this.drawMenuList(["RESUME", "RESTART", "QUIT TO MENU"], this.selectedMenu, 640, 332, 60);
    ctx.restore();
  }

  private drawMatchOver(): void {
    const ctx = this.ctx;
    this.drawOverlayShade();
    this.drawPanel(300, 136, 680, 448);
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const winnerColor = this.winner === "left" ? COLORS.left : COLORS.right;
    ctx.fillStyle = winnerColor;
    ctx.shadowBlur = 18;
    ctx.shadowColor = winnerColor;
    ctx.font = `64px ${MONO_STACK}`;
    ctx.fillText(`${this.winner === "left" ? "PLAYER ONE" : "PLAYER TWO"} WINS`, 640, 198);
    ctx.shadowBlur = 0;
    ctx.fillStyle = COLORS.text;
    ctx.font = `34px ${MONO_STACK}`;
    ctx.fillText(`FINAL SCORE ${this.score.p1} - ${this.score.p2}`, 640, 300);
    this.drawMenuList(["PLAY AGAIN", "MENU"], this.selectedMenu, 640, 392, 66);
    ctx.restore();
  }

  private drawCountdown(): void {
    const ctx = this.ctx;
    const shown = Math.max(1, Math.ceil(this.countdown));
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(230, 237, 243, 0.92)";
    ctx.font = `110px ${MONO_STACK}`;
    ctx.shadowColor = COLORS.ball;
    ctx.shadowBlur = 20;
    ctx.fillText(String(shown), 640, 360);
    ctx.restore();
  }

  private drawDebugOverlay(): void {
    const ctx = this.ctx;
    const shot = this.snapshot();
    this.drawPanel(18, 18, 360, 210, 12, 0.88);
    ctx.save();
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = COLORS.text;
    ctx.font = `18px ${MONO_STACK}`;
    const lines = [
      `screen: ${shot.screen}`,
      `mode: ${shot.mode}`,
      `score: ${shot.score.p1} - ${shot.score.p2}`,
      `ball: x=${shot.ball.x.toFixed(1)} y=${shot.ball.y.toFixed(1)}`,
      `      vx=${shot.ball.vx.toFixed(1)} vy=${shot.ball.vy.toFixed(1)}`,
      `      speed=${shot.ball.speed.toFixed(1)} spin=${shot.ball.spin.toFixed(1)}`,
      `left:  cy=${shot.paddles.left.cy.toFixed(1)} vy=${shot.paddles.left.vy.toFixed(1)}`,
      `right: cy=${shot.paddles.right.cy.toFixed(1)} vy=${shot.paddles.right.vy.toFixed(1)}`,
      `sim: ${shot.simTime.toFixed(3)} obstacle=${this.obstacleClock.toFixed(3)}`,
    ];
    let y = 34;
    for (const line of lines) {
      ctx.fillText(line, 36, y);
      y += 20;
    }
    ctx.restore();
  }

  private drawPanel(
    x: number,
    y: number,
    w: number,
    h: number,
    radius = 20,
    alpha = 0.78,
  ): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = `rgba(13, 19, 29, ${alpha})`;
    ctx.strokeStyle = COLORS.panelLine;
    ctx.lineWidth = 2;
    roundedRectPath(ctx, x, y, w, h, radius);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  private drawOverlayShade(): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.fillStyle = "rgba(11, 14, 20, 0.55)";
    ctx.fillRect(0, 0, FIELD_WIDTH, FIELD_HEIGHT);
    ctx.restore();
  }

  private drawMenuList(
    labels: string[],
    selected: number,
    centerX: number,
    startY: number,
    gap: number,
  ): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `40px ${MONO_STACK}`;
    labels.forEach((label, index) => {
      const y = startY + index * gap;
      const active = index === selected;
      if (active) {
        ctx.fillStyle = "rgba(255, 180, 84, 0.16)";
        roundedRectPath(ctx, centerX - 176, y - 24, 352, 48, 12);
        ctx.fill();
      }
      ctx.fillStyle = active ? COLORS.obstacle : COLORS.text;
      ctx.shadowBlur = active ? 16 : 0;
      ctx.shadowColor = active ? COLORS.obstacle : "transparent";
      ctx.fillText(label, centerX, y);
    });
    ctx.restore();
  }

  private installDebugApi(): void {
    const api = {
      version: 1 as const,
      reset: (options?: ResetOptions) => this.reset(options),
      step: (ticks: number) => this.step(ticks),
      setAutoStep: (enabled: boolean) => this.setAutoStep(enabled),
      snapshot: () => this.snapshot(),
      startMatch: (mode: Mode) => this.startMatch(mode),
      serve: () => this.serve(),
      setScore: (p1: number, p2: number) => this.setScore(p1, p2),
      setPaddle: (side: Side, state: Partial<PaddleState>) => this.setPaddle(side, state),
      setBall: (index: number, state: Partial<BallState>) => this.setBall(index, state),
      setAiControl: (enabled: boolean) => this.setAiControl(enabled),
      setObstacleClock: (time: number) => this.setObstacleClock(time),
      keyDown: (code: string) => this.keyDown(code),
      keyUp: (code: string) => this.keyUp(code),
      press: (code: string) => this.press(code),
    };
    Object.assign(window as Window & { __carom?: typeof api }, { __carom: api });
  }
}
