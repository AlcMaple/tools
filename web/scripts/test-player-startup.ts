import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { PLAY_PAGE } from '../server/player/page'

const script = PLAY_PAGE.slice(PLAY_PAGE.lastIndexOf('(function(){\n  var $'), PLAY_PAGE.lastIndexOf('</script>'))
function page(src: string, status = 504) {
  const nodes = new Map<string, ReturnType<typeof element>>()
  function element() {
    const children: unknown[] = []
    return { children, set textContent(s: string) { this.text = s; children.length = 0 }, text: '',
      appendChild(x: unknown) { children.push(x) }, classList: { add(){}, remove(){}, toggle(){}, contains(){return false} } }
  }
  function get(id: string) {
    if (!nodes.has(id)) nodes.set(id, element())
    return nodes.get(id)!
  }
  let time = 100
  let timer = () => {}
  const calls: string[] = [], logs: string[] = []
  const ctx = {
    URLSearchParams, URL, AbortController, AbortSignal, location: { search: '' }, navigator: { onLine: true },
    document: { hidden: false, addEventListener(){}, getElementById: get, createElement: element, querySelector(){return null} },
    window: { addEventListener(){} }, performance: { now: () => time },
    setInterval(fn: () => void) { timer = fn; return 1 }, clearInterval(){},
    __PAGE_ARGS__: {src, ep:10, id:'123'}, __PLAYER_SOURCES__: [],
    async fetch(url: string) {
      calls.push(url)
      if (url.includes('catalog=1')) return Response.json({title:'测试番',eps:[1,3,10,12],lines:[{source:5,name:'主线'}]})
      return Response.json({error:'播放地址签发超时',code:'XIFAN_PLAYBACK_TIMEOUT'}, {status})
    }
  }
  const api = runInNewContext(script.replace(/  boot\(\)\n\}\)\(\)/, `
    slog = function(msg){ logs.push(msg) }
    return { boot, setFetch:function(fn){ fetch=fn }, run: function(v){
      art = {video:v,loading:{}}; cur = {source:1,kind:'mp4'}; generation++
      qosStart(1); startStallWatch(v)
    }, background:function(){
      cacheWorker = {postMessage:function(m){logs.push('worker ' + m.type)}}
      bg={on:false,job:{hash:'fixture'}}
    }, read:function(){ return {qos,firstGen,generation,stallSince} }, mediaUrl }
  })()`), {...ctx,logs})
  return {api,get,calls,logs,ctx,tick(){time+=500;timer()}}
}
for (const status of [504,429,403,502]) {
  const p = page('xifan',status)
  await p.api.boot()
  assert.equal(p.get('ttl').text,'测试番')
  assert.equal(p.get('eps').children.length,4)
  assert.equal(p.get('lines').children.length,1)
  assert.equal(p.calls.length,2)
  assert.match(p.get('err-text').text,/签发/)
}
const race = page('xifan')
let pending: AbortSignal | undefined
let finish: (r: Response) => void = () => { throw new Error('missing pending request') }
let count = 0
race.api.setFetch((url: string, init: RequestInit) => {
  if (!count++) {
    pending = init.signal!
    return new Promise<Response>(resolve => { finish = resolve })
  }
  if (url.includes('catalog=1')) return Response.json({title:'新目录',eps:[2,10],lines:[{source:5,name:'主线'}]})
  return Response.json({error:'签发失败'},{status:502})
})
const old = race.api.boot()
assert.equal(race.get('eps').children.length,0)
await race.api.boot()
assert.equal(pending?.aborted,true)
finish(Response.json({title:'过期目录',eps:[10]}))
await old
assert.equal(race.get('ttl').text,'新目录')
assert.equal(race.get('eps').children.length,2)
assert.equal(count,3)
console.log('catalog survives signing errors; stale requests cancelled; no automatic retry')
const p = page('girigiri')
const v = Object.assign(new EventTarget(), { currentTime:0, duration:1422, paused:true, seeking:false, ended:false,
  readyState:3, networkState:2, playbackRate:1, buffered:{length:1,start:()=>0,end:()=>60}, seekable:{length:0},
  getVideoPlaybackQuality:()=>({totalVideoFrames:frames,droppedVideoFrames:0}) })
let frames = 1
const emit = (name:string) => v.dispatchEvent(new Event(name))
const wait = (n:number) => {while(n--) p.tick()}
p.api.run(v)
emit('loadstart');emit('canplay');wait(5)
assert.equal(p.api.read().stallSince,0)
p.api.background()
v.paused=false;emit('play');wait(44)
assert.ok(!p.logs.includes('worker job'))
assert.ok(p.logs.some(x=>x.includes('startup pending')))
v.paused=true;emit('pause');wait(6)
v.paused=false;emit('play');emit('playing');wait(44)
assert.equal(p.api.read().qos.startupMs,-1)
assert.equal(p.api.read().qos.stalls,0)
for(let i=0;i<4;i++){v.currentTime+=.5;p.tick()}
assert.equal(p.api.read().qos.startupMs,-1,'clock without advancing frames')
// 小幅连续拖动能绕开大跳变过滤，必须由跳转事件本身隔开样本
for(let i=0;i<3;i++){
  v.seeking=true;emit('seeking');v.currentTime+=.4;frames++
  v.seeking=false;emit('seeked');p.tick()
}
assert.equal(p.api.read().qos.startupMs,-1,'short seeks are not natural playback')
for(const pos of [42.9,0,90]){
  v.seeking=true;emit('seeking');v.currentTime=pos;frames++;p.tick()
  v.seeking=false;emit('seeked');wait(3)
}
assert.equal(p.api.read().qos.startupMs,-1)
assert.ok(!p.logs.some(x=>x.includes('stall recovered')))
p.ctx.document.hidden=true;wait(50);p.ctx.document.hidden=false
emit('playing')
for(let i=0;i<5;i++){ v.currentTime+=.5;frames+=12;p.tick() }
assert.ok(p.api.read().qos.startupMs>0)
assert.equal(p.api.read().firstGen,p.api.read().generation)
emit('waiting');wait(5);assert.ok(p.api.read().stallSince)
v.paused=true;emit('pause');wait(10);assert.equal(p.api.read().stallSince,0)
assert.equal(p.api.mediaUrl({kind:'hls',url:'direct'}),'direct')
assert.match(p.api.mediaUrl({kind:'mp4',url:'origin'}),/^\/api\/player\/stream/)
assert.equal(p.api.mediaUrl({kind:'hls',localHash:'abc'}),'/media-cache/abc/index.m3u8')
console.log('manual play, frozen clock, seek, hidden, natural progress, rebuffer, pause and routes OK')
