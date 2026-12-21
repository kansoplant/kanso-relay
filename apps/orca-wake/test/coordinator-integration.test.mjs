import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionSupervisor } from '../src/session-supervisor.mjs';
import { createSessionState } from '../src/session-state.mjs';
import { createCoordinatorHandoff } from '../src/coordinator-handoff.mjs';
import { coordinatorCommand } from '../src/coordinator-checkpoint.mjs';
import { readJson, pathsFor, atomicJson } from '../src/coordinator-store.mjs';
import { OrcaUnavailableError } from '../src/orca-inbox.mjs';
import { runRelayAgent } from '../../../scripts/relay-agent.mjs';
const recipient = 'codex-coordinator-ks-relay', head = 'a'.repeat(40);

test('supervisor sends only bootstrap until receipt, quiesces prior reader, then closes only retired idle old handle', async () => {
  const workspace=mkdtempSync(join(tmpdir(),'handoff-integration-')), sent=[], closed=[];
  const paths=pathsFor(workspace), identity=()=>({head,branch:'main'});
  mkdirSync(join(workspace,'.local/orca-checkpoints'),{recursive:true});
  const checkpoint='.local/orca-checkpoints/current.md';
  writeFileSync(join(workspace,checkpoint),'# Checkpoint\nVerified result; next: await task.\n');
  const inbox={resolveTarget:async()=>{throw new OrcaUnavailableError('none',{code:'no_terminal'});},
    sendWake:async args=>{sent.push(args);return {ok:true};}};
  let launches=0, unusable=false, failSettlement=false, poolUnusable=false;
  const launcher={launch:async()=>({handle:'term-'+(++launches)}),
    terminalStatus:async h=>unusable&&h==='term-1'?'quota_exhausted':'ready',
    listHandles:async()=>Array.from({length:launches},(_,i)=>'term-'+(i+1)),
    closeIdle:async h=>{closed.push(h);return true;}};
  const pool={health:async()=>({ok:true}),acquire:async()=>({leaseId:'lease-'+launches,
    leaseToken:'synthetic-memory-only',profile:'tk3',launcherProfile:3,renewAfterSeconds:60}),
    activate:async()=>({ok:true}),fail:async()=>{if(failSettlement)throw Error('unconfirmed');return {ok:true};},profile:async()=>({status:poolUnusable?'quota_exhausted':'available'}),
    refresh:async()=>({ok:true}),release:async()=>({ok:true})};
  const handoff=createCoordinatorHandoff({workspace,recipient,inbox,launcher,identity});
  const sessionState=createSessionState({statePath:join(workspace,'pool-session.json')});
  const supervisor=createSessionSupervisor({workspacePath:workspace,recipientHandle:recipient,
    inbox,launcher,pool,handoff,sessionState,autoLaunchEnabled:true,
    getWatcherHealthSnapshot:()=>({alive:true,code:'alive'}),
    timers:{setTimeout:()=>({unref(){}}),clearTimeout(){}}});
  const wake=()=>supervisor.ensureWakeTarget({text:'RELAY_IDS_ONLY',entryId:'entry-1',messageId:'message-1',recipientHandle:recipient});
  const cmd=(terminal,command,extra={})=>coordinatorCommand({workspace,recipient,terminal,command,identity,...extra});
  try {
    assert.equal((await wake()).code,'handoff_pending');
    assert.equal(launches,1);assert.equal(sent.length,1);
    assert.notEqual(sent[0].text,'RELAY_IDS_ONLY');
    await wake();assert.equal(sent.length,1);
    await cmd('term-1','resume',{epoch:readJson(paths.state).epoch,verifiedHead:head});
    assert.equal((await wake()).ok,true);
    assert.equal(sent.at(-1).text,'RELAY_IDS_ONLY');
    unusable=true;
    assert.equal((await wake()).code,'retirement_required');
    assert.equal(launches,1);
    const epoch=readJson(paths.state).epoch;
    await cmd('term-1','checkpoint',{file:checkpoint});
    await cmd('term-1','retire',{epoch,quiescent:true});
    unusable=false;failSettlement=true;
    assert.equal((await wake()).code,'pool_release_unconfirmed');
    assert.equal(launches,1);failSettlement=false;
    assert.equal((await wake()).code,'handoff_pending');
    assert.equal(launches,2);
    assert.equal(closed.length,0);
    await cmd('term-2','resume',{epoch,verifiedHead:head});
    assert.equal((await wake()).ok,true);
    assert.deepEqual(closed,['term-1']);
    assert.equal(sent.at(-1).handle,'term-2');
    poolUnusable=true;await supervisor.renewOnce();
    assert.equal(readJson(paths.state).phase,'fenced');
    assert.equal(launches,2);
  } finally {await supervisor.shutdown();}
});

test('confirmed-dead legacy predecessor self-recovers without delivering work before resume', async () => {
  const workspace=mkdtempSync(join(tmpdir(),'dead-predecessor-integration-')), paths=pathsFor(workspace);
  const identity=()=>({head,branch:'main'}), checkpoint='.local/orca-checkpoints/current.md';
  mkdirSync(join(workspace,'.local/orca-checkpoints'),{recursive:true});
  writeFileSync(join(workspace,checkpoint),'# Checkpoint\nNext: resume pending Relay work.\n');
  let clock=1000,target='term-legacy',handles=['term-legacy'],launches=0,acquires=0;
  const sent=[];
  const inbox={
    resolveTarget:async()=>{if(target)return {handle:target};throw new OrcaUnavailableError('none',{code:'no_terminal'});},
    sendWake:async args=>{sent.push(args);return {ok:true};},
  };
  const launcher={
    launch:async()=>{const handle='term-new-'+(++launches);handles.push(handle);return {handle};},
    terminalStatus:async()=> 'ready', listHandles:async()=>handles, closeIdle:async()=>false,
  };
  const pool={health:async()=>({ok:true}),acquire:async()=>{acquires++;return {leaseId:'lease-1',
    leaseToken:'synthetic-memory-only',profile:'tk3',launcherProfile:3,renewAfterSeconds:60};},
    activate:async()=>({ok:true}),renew:async()=>({}),release:async()=>({}),fail:async()=>({}),
    profile:async()=>({status:'available'}),refresh:async()=>({ok:true})};
  const handoff=createCoordinatorHandoff({workspace,recipient,inbox,launcher,identity,now:()=>clock,
    deadPredecessorGraceMs:100});
  const sessionState=createSessionState({statePath:join(workspace,'pool-session.json')});
  const supervisor=createSessionSupervisor({workspacePath:workspace,recipientHandle:recipient,
    inbox,launcher,pool,handoff,sessionState,autoLaunchEnabled:true,now:()=>clock,
    getWatcherHealthSnapshot:()=>({alive:true,code:'alive'}),
    timers:{setTimeout:()=>({unref(){}}),clearTimeout(){}}});
  const wake=()=>supervisor.ensureWakeTarget({text:'RELAY_IDS_ONLY',entryId:'entry-1',
    messageId:'message-1',recipientHandle:recipient});
  try {
    await coordinatorCommand({workspace,recipient,terminal:'term-legacy',command:'checkpoint',
      file:checkpoint,identity,now:()=>clock});
    assert.equal((await wake()).code,'retirement_required');
    assert.equal(acquires,0);assert.equal(sent.length,0);
    target=null;handles=[];
    assert.equal((await wake()).code,'predecessor_absence_grace');
    clock+=100;
    assert.equal((await wake()).code,'handoff_pending');
    assert.equal(acquires,1);assert.equal(launches,1);assert.equal(sent.length,1);
    assert.notEqual(sent[0].text,'RELAY_IDS_ONLY');
    const state=readJson(paths.state);
    assert.equal(state.retirementMode,'confirmed_absent');
    await coordinatorCommand({workspace,recipient,terminal:'term-new-1',command:'resume',
      epoch:state.epoch,verifiedHead:head,identity,now:()=>clock});
    assert.equal((await wake()).ok,true);
    assert.equal(sent.at(-1).text,'RELAY_IDS_ONLY');
  } finally {await supervisor.shutdown();}
});

test('actual relay-agent rejects fenced and old terminal before any network request, preserves current allowlist flow', async () => {
  const workspace=mkdtempSync(join(tmpdir(),'relay-fence-integration-')), paths=pathsFor(workspace);
  mkdirSync(join(workspace,'.local'),{recursive:true});
  mkdirSync(join(workspace,'config'),{recursive:true});
  const configPath=join(workspace,'.local/relay-agent.local.json');
  writeFileSync(configPath,JSON.stringify({relayUrl:'https://relay.example.test',agentHandle:recipient,
    tokenEnvironmentVariable:'SYNTHETIC_TEST_TOKEN'}));
  writeFileSync(join(workspace,'config/relay-agent.json'),JSON.stringify({allowedSenders:['muse-hanah']}));
  atomicJson(paths.state,{version:1,workspace:paths.root,recipient,epoch:'11111111-1111-4111-8111-111111111111',
    phase:'active',handle:'term-current'});
  let requests=0;
  const call=terminal=>runRelayAgent({cwd:workspace,env:{KANSO_RELAY_AGENT_CONFIG:configPath,ORCA_TERMINAL_HANDLE:terminal,
    SYNTHETIC_TEST_TOKEN:'synthetic-not-a-credential'},fetchImpl:async()=>{requests++;return new Response(JSON.stringify({data:[],total:0}));}});
  await assert.rejects(call('term-old'),{code:'coordinator_not_active'});assert.equal(requests,0);
  await assert.rejects(call(undefined),{code:'coordinator_not_active'});assert.equal(requests,0);
  assert.equal((await call('term-current')).status,'idle');assert.equal(requests,1);
  atomicJson(paths.state,{...readJson(paths.state),phase:'bootstrapping'});
  await assert.rejects(call('term-current'),{code:'coordinator_not_active'});assert.equal(requests,1);
});
