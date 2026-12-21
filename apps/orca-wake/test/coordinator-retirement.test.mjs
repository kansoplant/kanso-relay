import assert from 'node:assert/strict';
import test from 'node:test';
import { createTerminalLauncher } from '../src/terminal-launcher.mjs';
test('closeIdle scopes discovery, refuses working/blocked/unknown, closes exact idle handle and verifies removal',async()=>{
  const workspace='C:/workspace/Kanso_Relay'; let status='working', present=true;const closes=[];
  const launcher=createTerminalLauncher({workspacePath:workspace,execImpl:async(_bin,args)=>{
    if(args[0]==='terminal'&&args[1]==='list'){
      assert.deepEqual(args.slice(2),['--worktree','path:'+workspace,'--json']);
      return {code:0,stdout:JSON.stringify({result:{terminals:present?[{handle:'term-old'}]:[]}})};
    }
    if(args[0]==='worktree')return {code:0,stdout:JSON.stringify({result:{worktrees:[{path:workspace,
      agents:[{address:'term-old',state:status,hasLivePty:true}]}]}})};
    if(args[0]==='terminal'&&args[1]==='close'){
      assert.deepEqual(args,['terminal','close','--terminal','term-old','--json']);
      closes.push('term-old');present=false;return {code:0,stdout:'{}'};
    }
    throw Error('unexpected command');
  }});
  for(const value of ['working','unknown','action-required']){
    status=value;assert.equal(await launcher.closeIdle('term-old'),false);
  }
  assert.equal(await launcher.closeIdle('term-other'),true);assert.equal(closes.length,0);
  status='idle';assert.equal(await launcher.closeIdle('term-old'),true);
  assert.deepEqual(closes,['term-old']);
});
