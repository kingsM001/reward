import { useEffect, useMemo, useState } from "react";
import { motion } from "framer-motion";

/** --------------------------
 *  Types & helpers
 *  -------------------------*/
type Address = string;
type Activity = string;

type EngineState = {
  activityRewards: Record<Activity, number>;            // tokens (human units)
  hasClaimedActivity: Record<Address, Record<Activity, boolean>>;
  lastClaimTime: Record<Address, Record<Activity, number>>; // unix seconds
  dailyClaimedAmount: Record<Address, number>;
  lastClaimDate: Record<Address, number>;               // day index
  dailyClaimLimit: number;                              // tokens/day
  cooldownPeriod: number;                               // seconds
  contractBalance: number;                              // tokens in "vault"
};

const nowSec = () => Math.floor(Date.now() / 1000);
const dayIndex = (ts = nowSec()) => Math.floor(ts / 86400);

// localStorage keys
const KEY = "telegram-rewards-sim:v1";

const defaultState: EngineState = {
  activityRewards: {
    daily_checkin: 10,
    invite_friend: 50,
    complete_task: 25,
    share_post: 15,
  },
  hasClaimedActivity: {},
  lastClaimTime: {},
  dailyClaimedAmount: {},
  lastClaimDate: {},
  dailyClaimLimit: 1000,
  cooldownPeriod: 3600,
  contractBalance: 10000, // preload vault so claims work out of the box
};

function loadState(): EngineState {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaultState;
    const parsed = JSON.parse(raw) as Partial<EngineState>;
    // guard for schema drift
    return { ...defaultState, ...parsed };
  } catch {
    return defaultState;
  }
}

function saveState(state: EngineState) {
  localStorage.setItem(KEY, JSON.stringify(state));
}

/** --------------------------
 *  Reward Engine (simulates your Solidity contract)
 *  -------------------------*/
class RewardEngine {
  private s: EngineState;
  private onStateChange: (s: EngineState) => void;

  constructor(initial: EngineState, onStateChange: (s: EngineState) => void) {
    this.s = initial;
    this.onStateChange = onStateChange;
  }

  /** Reads */
  get state() { return this.s; }
  getAllActivityTypes(): Activity[] { return Object.keys(this.s.activityRewards); }
  getReward(a: Activity) { return this.s.activityRewards[a] ?? 0; }
  getRemainingDailyLimit(user: Address): number {
    const today = dayIndex();
    const lastDate = this.s.lastClaimDate[user] ?? 0;
    if (lastDate !== today) return this.s.dailyClaimLimit;
    return Math.max(0, this.s.dailyClaimLimit - (this.s.dailyClaimedAmount[user] ?? 0));
  }
  nextEligibleAt(user: Address, activity: Activity): number | null {
    const last = this.s.lastClaimTime[user]?.[activity];
    if (!last) return null;
    return last + this.s.cooldownPeriod;
  }
  canClaim(user: Address, activity: Activity): { ok: boolean; reason?: string } {
    const amount = this.s.activityRewards[activity] ?? 0;
    if (amount <= 0) return { ok: false, reason: "Invalid activity type" };

    // Non-repeatable: anything except daily_checkin
    if (activity !== "daily_checkin") {
      if (this.s.hasClaimedActivity[user]?.[activity]) {
        return { ok: false, reason: "Activity already claimed" };
      }
    }

    // Cooldown
    const last = this.s.lastClaimTime[user]?.[activity];
    if (last && nowSec() < last + this.s.cooldownPeriod) {
      const wait = (last + this.s.cooldownPeriod) - nowSec();
      return { ok: false, reason: `Cooldown active: wait ${Math.ceil(wait)}s` };
    }

    // Daily limit
    const today = dayIndex();
    const lastDate = this.s.lastClaimDate[user] ?? 0;
    const current = lastDate === today ? (this.s.dailyClaimedAmount[user] ?? 0) : 0;
    if (current + amount > this.s.dailyClaimLimit) {
      return { ok: false, reason: "Daily claim limit exceeded" };
    }

    // Vault balance
    if (this.s.contractBalance < amount) {
      return { ok: false, reason: "Insufficient vault balance" };
    }

    return { ok: true };
  }

  /** Writes (admin-ish) */
  setActivityReward(activity: Activity, amount: number) {
    const next = { ...this.s.activityRewards, [activity]: Math.max(0, amount) };
    this.s = { ...this.s, activityRewards: next };
    this.onStateChange(this.s);
  }
  addActivity(activity: Activity, amount: number) {
    if (!activity.trim()) return;
    this.setActivityReward(activity.trim(), Math.max(0, amount));
  }
  setDailyClaimLimit(v: number) {
    this.s = { ...this.s, dailyClaimLimit: Math.max(0, Math.floor(v)) };
    this.onStateChange(this.s);
  }
  setCooldownPeriod(seconds: number) {
    this.s = { ...this.s, cooldownPeriod: Math.max(0, Math.floor(seconds)) };
    this.onStateChange(this.s);
  }
  deposit(amount: number) {
    this.s = { ...this.s, contractBalance: this.s.contractBalance + Math.max(0, amount) };
    this.onStateChange(this.s);
  }
  withdraw(amount: number) {
    const v = Math.max(0, amount);
    if (v > this.s.contractBalance) throw new Error("Insufficient balance");
    this.s = { ...this.s, contractBalance: this.s.contractBalance - v };
    this.onStateChange(this.s);
  }
  resetUserClaim(user: Address, activity: Activity) {
    const claimed = { ...(this.s.hasClaimedActivity[user] ?? {}) };
    const times = { ...(this.s.lastClaimTime[user] ?? {}) };
    delete claimed[activity];
    delete times[activity];
    const s = { ...this.s };
    s.hasClaimedActivity = { ...s.hasClaimedActivity, [user]: claimed };
    s.lastClaimTime = { ...s.lastClaimTime, [user]: times };
    this.s = s;
    this.onStateChange(this.s);
  }

  /** Core */
  distributeReward(user: Address, activity: Activity) {
    const check = this.canClaim(user, activity);
    if (!check.ok) throw new Error(check.reason || "Cannot claim");

    const amount = this.s.activityRewards[activity];
    const today = dayIndex();

    // reset day bucket if new day
    const lastDate = this.s.lastClaimDate[user] ?? 0;
    const baseDaily = lastDate === today ? (this.s.dailyClaimedAmount[user] ?? 0) : 0;

    const s = { ...this.s };

    // mark claimed (for non-repeatable)
    if (activity !== "daily_checkin") {
      const prev = s.hasClaimedActivity[user] ?? {};
      s.hasClaimedActivity = { ...s.hasClaimedActivity, [user]: { ...prev, [activity]: true } };
    }

    // update last claim time
    const prevTimes = s.lastClaimTime[user] ?? {};
    s.lastClaimTime = { ...s.lastClaimTime, [user]: { ...prevTimes, [activity]: nowSec() } };

    // update daily totals
    s.lastClaimDate = { ...s.lastClaimDate, [user]: today };
    s.dailyClaimedAmount = { ...s.dailyClaimedAmount, [user]: baseDaily + amount };

    // transfer tokens out of vault
    s.contractBalance = s.contractBalance - amount;

    this.s = s;
    this.onStateChange(this.s);

    // mimic event
    return {
      user,
      amount,
      activityType: activity,
      timestamp: nowSec(),
      message: `Rewarded ${amount} tokens for ${activity}`,
    };
  }

  batchDistributeReward(users: Address[], activity: Activity) {
    const results: { user: Address; success: boolean; error?: string }[] = [];
    for (const u of users) {
      try {
        this.distributeReward(u, activity);
        results.push({ user: u, success: true });
      } catch (e: unknown) {
        const errMsg = e instanceof Error ? e.message : "failed";
        results.push({ user: u, success: false, error: errMsg });
      }
    }
    return results;
  }
}

/** --------------------------
 *  React UI
 *  -------------------------*/
export default function App() {
  const [state, setState] = useState<EngineState>(() => loadState());
  const engine = useMemo(() => new RewardEngine(state, (s) => {
    setState(s);
    saveState(s);
  }), []); // instantiate only on mount

  const [user, setUser] = useState<Address>("0xUser1");
  const [activity, setActivity] = useState<Activity>("daily_checkin");
  const [msg, setMsg] = useState<{ tone: "ok"|"warn"|"err"; text: string } | null>(null);

  // Admin inputs
  const [newActivity, setNewActivity] = useState("");
  const [newActivityAmt, setNewActivityAmt] = useState(5);
  const [depositAmt, setDepositAmt] = useState(100);

  useEffect(() => {
    // keep selected activity valid
    if (!engine.getAllActivityTypes().includes(activity)) {
      const first = engine.getAllActivityTypes()[0];
      if (first) setActivity(first);
    }
  }, [state.activityRewards]);

  const can = engine.canClaim(user, activity);
  const nextAt = engine.nextEligibleAt(user, activity);

  const claim = () => {
    try {
      const res = engine.distributeReward(user, activity);
      setMsg({ tone: "ok", text: res.message });
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : "Claim failed";
      setMsg({ tone: "err", text: errMsg });
    }
  };

  const batchClaim = () => {
    const users = ["0xUser1", "0xUser2", "0xUser3", "0xAlice", "0xBob"];
    const results = engine.batchDistributeReward(users, activity);
    const ok = results.filter(r => r.success).length;
    const fail = results.length - ok;
    setMsg({ tone: fail ? "warn" : "ok", text: `Batch: ${ok} success, ${fail} failed` });
  };

  return (
    <motion.div 
      className="container"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
    >
    <div className="container">
      <div className="grid" style={{gridTemplateColumns: "1fr"}}>

        <motion.div 
          className="card"
          initial={{ y: -20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 0.3 }}
        >
        <div className="card">
          <div className="row" style={{justifyContent:"space-between"}}>
            <h1 className="h h-xl">Telegram Bot Rewards — Local Simulation</h1>
            <span className="badge">Demo • Off-chain</span>
          </div>
          <div className="notice" style={{marginTop: 8}}>
            Mirrors your Solidity logic: activities, cooldown, one-time claims, daily limits, and a vault balance.
            Tokens here are simple numbers (no 18-decimals).
          </div>
        </div>
      </motion.div>

        <motion.div 
          className="card"
          initial={{ y: -20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 0.3 }}
        >
        {/* USER PANEL */}
        <div className="card">
          <h2 className="h h-lg">User</h2>
          <div className="row">
            <label>User address</label>
            <input
              value={user}
              onChange={(e) => setUser(e.target.value)}
              placeholder="0xYourUser"
              style={{minWidth:260}}
            />
            <select value={user} onChange={(e)=> setUser(e.target.value)}>
              {["0xUser1","0xUser2","0xUser3","0xAlice","0xBob"].map(u =>
                <option key={u} value={u}>{u}</option>
              )}
            </select>
            <div className="row">
              <span>Daily used:</span>
              <strong className="stat">{(state.dailyClaimedAmount[user] ?? 0)} / {state.dailyClaimLimit}</strong>
            </div>
            <div className="row">
              <span>Vault balance:</span>
              <strong className="stat">{state.contractBalance} tokens</strong>
            </div>
          </div>
          <hr />
          <h3 className="h">Claim</h3>
          <div className="row">
            <label>Activity</label>
            <select value={activity} onChange={(e)=> setActivity(e.target.value)}>
              {engine.getAllActivityTypes().map(a =>
                <option key={a} value={a}>{a} — {engine.getReward(a)} tokens</option>
              )}
            </select>
            <button className="primary" disabled={!can.ok} onClick={claim}>Claim</button>
            <button onClick={batchClaim}>Batch demo</button>
          </div>
          <div style={{marginTop:10}}>
            <div className="row" style={{gap:8}}>
              <span>Status:</span>
              {can.ok ? (
                <span className="badge" style={{background:"#34d399", color:"#062014"}}>Eligible</span>
              ) : (
                <span className="badge" style={{background:"#ef4444", color:"#2a0a0a"}}>{can.reason}</span>
              )}
            </div>
            {nextAt && nowSec() < nextAt && (
              <div style={{marginTop:6, fontSize:14, color:"var(--muted)"}}>
                Next claim for <span className="kbd">{activity}</span> at <span className="stat">{new Date(nextAt*1000).toLocaleTimeString()}</span>
              </div>
            )}
          </div>
          {msg && (
            <div className="notice" style={{marginTop:10, borderColor: msg.tone==="ok" ? "rgba(52,211,153,.5)" : msg.tone==="warn" ? "rgba(245,158,11,.5)" : "rgba(239,68,68,.5)" }}>
              {msg.text}
            </div>
          )}
        </div>
</motion.div>

          <motion.div 
          className="card"
          initial={{ y: -20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 0.3 }}
        >
        {/* ACTIVITIES TABLE */}
        <div className="card">
          <h2 className="h h-lg">Activities</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Activity</th>
                <th>Reward</th>
                <th>Set Reward</th>
                <th>Has Claimed? (one-time)</th>
                <th>Last Claim</th>
              </tr>
            </thead>
            <tbody>
              {engine.getAllActivityTypes().map(a => {
                const claimed = (state.hasClaimedActivity[user] ?? {})[a] ? "Yes" : "No";
                const last = (state.lastClaimTime[user] ?? {})[a];
                return (
                  <tr key={a}>
                    <td><span className="kbd">{a}</span></td>
                    <td className="stat">{engine.getReward(a)}</td>
                    <td>
                      <div className="row">
                        <input type="number" min={0} value={engine.getReward(a)}
                               onChange={(e)=> engine.setActivityReward(a, Number(e.target.value))}
                               style={{width:120}} />
                      </div>
                    </td>
                    <td>{a==="daily_checkin" ? "Repeatable" : claimed}</td>
                    <td>{last ? new Date(last*1000).toLocaleString() : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <div className="row" style={{marginTop:10}}>
            <input placeholder="new activity id (e.g. watch_ad)"
                   value={newActivity} onChange={(e)=> setNewActivity(e.target.value)} style={{minWidth:240}} />
            <input type="number" min={0} value={newActivityAmt} onChange={(e)=> setNewActivityAmt(Number(e.target.value))} />
            <button onClick={()=> { engine.addActivity(newActivity, newActivityAmt); setNewActivity(""); }}>Add Activity</button>
          </div>
        </div>
</motion.div>


        <motion.div 
          className="card"
          initial={{ y: -20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 0.3 }}
        >
        {/* ADMIN */}
        <div className="card">
          <h2 className="h h-lg">Admin</h2>
          <div className="grid" style={{gridTemplateColumns:"repeat(auto-fit, minmax(220px, 1fr))"}}>
            <div>
              <div className="h">Daily Claim Limit</div>
              <div className="row">
                <input type="number" min={0} value={state.dailyClaimLimit}
                       onChange={(e)=> engine.setDailyClaimLimit(Number(e.target.value))} />
              </div>
            </div>
            <div>
              <div className="h">Cooldown (seconds)</div>
              <div className="row">
                <input type="number" min={0} value={state.cooldownPeriod}
                       onChange={(e)=> engine.setCooldownPeriod(Number(e.target.value))} />
              </div>
            </div>
            <div>
              <div className="h">Vault</div>
              <div className="row">
                <input type="number" min={0} value={depositAmt} onChange={(e)=> setDepositAmt(Number(e.target.value))} />
                <button onClick={()=> engine.deposit(depositAmt)}>Deposit</button>
                <button onClick={()=> {
                  try { engine.withdraw(depositAmt); setMsg({tone:"ok", text:`Withdrew ${depositAmt}`}); }
                  catch (e:any) { setMsg({tone:"err", text:e?.message || "Withdraw failed"}); }
                }}>Withdraw</button>
              </div>
            </div>
          </div>
          <hr />
          <div className="row">
            <input placeholder="user address to reset" value={user} onChange={(e)=> setUser(e.target.value)} />
            <select value={activity} onChange={(e)=> setActivity(e.target.value)}>
              {engine.getAllActivityTypes().map(a => <option key={a} value={a}>{a}</option>)}
            </select>
            <button onClick={()=> { engine.resetUserClaim(user, activity); setMsg({tone:"ok", text:`Reset ${user} / ${activity}`}); }}>Reset User Claim</button>
            <button onClick={()=> { localStorage.removeItem(KEY); location.reload(); }}>Reset All (clear storage)</button>
          </div>
        </div>
</motion.div>

       
      </div>
    </div>
    </motion.div>
  );
}
