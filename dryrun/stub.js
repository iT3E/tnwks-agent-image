const http=require("http");http.createServer((q,s)=>{let b="";q.on("data",d=>b+=d).on("end",()=>{
if(!/messages/.test(q.url)){s.writeHead(200);return s.end("{}")}
if(process.env.STUB_400){s.writeHead(400,{"content-type":"application/json"});return s.end(JSON.stringify({type:"error",error:{type:"invalid_request_error",message:"Third-party apps now draw from your extra usage, not your plan limits."}}))}
let j={};try{j=JSON.parse(b)}catch{}
const text="ok from the fake model, a short summary of the talk so far.",msg={id:"msg_"+Date.now(),type:"message",role:"assistant",model:j.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:3000,output_tokens:1}};
if(!j.stream){s.writeHead(200,{"content-type":"application/json"});return s.end(JSON.stringify({...msg,content:[{type:"text",text}],stop_reason:"end_turn"}))}
s.writeHead(200,{"content-type":"text/event-stream"});const e=(t,d)=>s.write("event: "+t+"\ndata: "+JSON.stringify({type:t,...d})+"\n\n");
e("message_start",{message:msg});e("content_block_start",{index:0,content_block:{type:"text",text:""}});e("content_block_delta",{index:0,delta:{type:"text_delta",text}});e("content_block_stop",{index:0});e("message_delta",{delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:12}});e("message_stop",{});s.end()})}).listen(4000,"127.0.0.1");
