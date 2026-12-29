// Drives the agent hosts installed on this machine against a local stand-in for the
// model, so no account, network or model call is needed. Each host gets a private home:
// register Callisto twice, call status through the host, and check the reply that the
// host hands back to the model. Usage: node packages/firefox-rs/tests/hosts.mjs [host…]
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {delimiter,join,resolve} from 'node:path';

const launcher=resolve('scripts/callisto.mjs'),name='callisto-zen';
const relay=process.env.CALLISTO_FIREFOX_BINARY||resolve('packages/firefox-rs/target/release/callisto-firefox-tab-mcp');
const event=(type,data)=>`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`;

// One reply per API: call the tool if there is one and it has not answered yet.
const apis={
  '/v1/messages':call=>{
    const message={id:'msg_'+Date.now(),type:'message',role:'assistant',model:'stand-in',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}};
    const block=call?{type:'tool_use',id:call.id,name:call.name,input:{}}:{type:'text',text:''};
    const delta=call?{type:'input_json_delta',partial_json:JSON.stringify(call.input)}:{type:'text_delta',text:'finished'};
    return event('message_start',{message})+event('content_block_start',{index:0,content_block:block})+event('content_block_delta',{index:0,delta})
      +event('content_block_stop',{index:0})+event('message_delta',{delta:{stop_reason:call?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:1}})+event('message_stop',{});
  },
  '/v1/responses':call=>{
    const item=call?{type:'function_call',id:'fc_1',call_id:call.id,name:call.name,...(call.namespace?{namespace:call.namespace}:{}),arguments:JSON.stringify(call.input)}
      :{type:'message',id:'msg_1',role:'assistant',content:[{type:'output_text',text:'finished',annotations:[]}]};
    return event('response.created',{response:{id:'resp_1'}})+event('response.output_item.done',{output_index:0,item})
      +event('response.completed',{response:{id:'resp_1',usage:{input_tokens:1,output_tokens:1,total_tokens:2}}});
  },
  '/v1/chat/completions':call=>{
    const chunk=(delta,finish_reason=null)=>`data: ${JSON.stringify({id:'chat_1',object:'chat.completion.chunk',created:1,model:'stand-in',choices:[{index:0,delta,finish_reason}]})}\n\n`;
    return (call?chunk({role:'assistant',tool_calls:[{index:0,id:call.id,type:'function',function:{name:call.name,arguments:JSON.stringify(call.input)}}]})+chunk({},'tool_calls')
      :chunk({role:'assistant',content:'finished'})+chunk({},'stop'))+'data: [DONE]\n\n';
  },
};
// Each host shows MCP tools to the model in its own way.
const routes={
  claude:(tools,answers)=>{
    const callisto=`mcp__${name}__callisto`;
    if(!tools.some(tool=>tool.name==='ToolSearch'))return null;
    return [{name:'ToolSearch',input:{query:'select:'+callisto}},{name:callisto,input:{op:'status'}}][answers];
  },
  codex:(tools,answers)=>{
    const namespace=tools.find(tool=>tool.type==='namespace'&&/callisto/.test(tool.name));
    return namespace&&!answers?{name:'callisto',namespace:namespace.name,input:{op:'status'}}:null;
  },
  opencode:(tools,answers)=>tools.some(tool=>tool.function.name==='execute')&&!answers
    ?{name:'execute',input:{code:`return await tools["${name}"].callisto_status({})`}}:null,
};
async function model(route) {
  const requests=[];
  const server=createServer(async (request,response)=>{
    const chunks=[];for await(const chunk of request)chunks.push(chunk);
    const path=new URL(request.url,'http://localhost').pathname,reply=apis[path];
    if(!reply||request.method!=='POST'){response.statusCode=404;response.end('{}');return;}
    const body=JSON.parse(Buffer.concat(chunks));requests.push({path,body});
    const answers=JSON.stringify(body.messages??body.input).match(/"type":"tool_result"|"type":"function_call_output"|"role":"tool"/g)?.length??0;
    response.setHeader('Content-Type','text/event-stream');
    const call=requests.length<20?route(body.tools??[],answers):null;
    response.end(reply(call&&{...call,id:'toolu_'+requests.length}));
  });
  await new Promise(done=>server.listen(0,'127.0.0.1',done));
  return {requests,url:`http://127.0.0.1:${server.address().port}/v1`,close:()=>{server.closeAllConnections();server.close();}};
}

const hosts={
  claude:{run:(url,home)=>({args:['-p','Check the browser.','--allowedTools',`mcp__${name}__callisto`],env:{ANTHROPIC_BASE_URL:url.replace(/\/v1$/,''),ANTHROPIC_API_KEY:'stand-in',CLAUDE_CONFIG_DIR:join(home,'.claude'),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'}}),
    env:home=>({CLAUDE_CONFIG_DIR:join(home,'.claude')})},
  codex:{run:url=>({args:['exec','--skip-git-repo-check','-c','model_provider=standin','-c',`model_providers.standin={name="standin",base_url="${url}",wire_api="responses"}`,'-c',`mcp_servers.${name}.default_tools_approval_mode="approve"`,'-m','gpt-5','Check the browser.'],env:{}})},
  opencode:{run:async(url,home)=>{
    await writeFile(join(home,'work/opencode.json'),JSON.stringify({provider:{standin:{npm:'@ai-sdk/openai-compatible',name:'standin',options:{baseURL:url,apiKey:'stand-in'},models:{model:{name:'model'}}}}}));
    return {args:['run','-m','standin/model','Check the browser.'],env:{OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_DISABLE_MODELS_FETCH:'1'}};
  }},
};
const installed=host=>process.env.PATH.split(delimiter).some(directory=>existsSync(join(directory,host)));

function execute(command,args,{env,cwd,seconds=60}) {
  return new Promise(done=>{
    const child=spawn(command,args,{env,cwd,stdio:['ignore','pipe','pipe']});let output='';
    for(const stream of [child.stdout,child.stderr])stream.on('data',data=>output+=data);
    const timer=setTimeout(()=>{output+='\n(timed out)';child.kill('SIGKILL');},seconds*1000);
    child.on('error',error=>{output+=error.message;}).on('close',code=>{clearTimeout(timer);done({code,output});});
  });
}

async function verify(host) {
  const home=await mkdtemp(join(tmpdir(),`callisto-host-${host}-`)),server=await model(routes[host]);
  const env={PATH:process.env.PATH,HOME:home,TERM:'dumb',LANG:'C.UTF-8',CALLISTO_FIREFOX_STATE_DIR:join(home,'relay'),...hosts[host].env?.(home)};
  try {
    await mkdir(join(home,'work'));
    const options={env,cwd:join(home,'work')};
    for(const attempt of ['first','repeated']){
      const setup=await execute(process.execPath,[launcher,'setup','zen',host],options);
      assert.equal(setup.code,0,`${attempt} registration: ${setup.output}`);
    }
    const {args,env:extra}=await hosts[host].run(server.url,home);
    const run=await execute(host,args,{...options,env:{...env,...extra}});
    if(process.env.HOSTS_DEBUG)await writeFile(join(process.env.HOSTS_DEBUG,host+'.json'),JSON.stringify({run,requests:server.requests},null,1));
    assert.ok(server.requests.some(({body})=>/connected\\+":false/.test(JSON.stringify(body))),`status did not reach the model: ${run.output.slice(-1500)}`);
    assert.match(run.output,/finished/);
    assert.ok(existsSync(join(home,'relay/relay.sock')),'the host started its own relay elsewhere');
    console.log(`PASS ${host}`);
  } finally {
    server.close();
    await execute(relay,['--stop-relay'],{env,cwd:home});
    await rm(home,{recursive:true,force:true});
  }
}

const wanted=process.argv.length>2?process.argv.slice(2):Object.keys(hosts).filter(installed);
const results=await Promise.allSettled(wanted.map(verify));
results.forEach((result,index)=>{if(result.status==='rejected'){console.error(`FAIL ${wanted[index]}: ${result.reason.message}`);process.exitCode=1;}});
if(!wanted.length)console.log('No supported agent host is installed.');
