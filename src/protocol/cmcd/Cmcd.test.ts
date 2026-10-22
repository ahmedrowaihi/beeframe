import { describe, expect, it } from "vitest"
import { cmcdFromRequest, isEventContentType, parseCmcd, recordsOf } from "./Cmcd.ts"

const SPEC_8_1_1_QUERY =
  "CMCD=bl%3D%282000%29%2Cbr%3D%283000%3Bv%29%2Ccid%3D%22content-id-123%22%2Cd%3D4000%2Cdl%3D1000%2Cmtp%3D%2815000%29%2Cnor%3D%28%22next-seg.mp4%22%29%2Cot%3Dv%2Crtp%3D12000%2Csf%3Dd%2Csid%3D%22session-id-123%22%2Cst%3Dv%2Csta%3Dp%2Ctb%3D%286000%3Bv%29%2Cv%3D2"

const SPEC_8_1_1_HEADERS = {
  "CMCD-Request": "bl=(2000),dl=1000,mtp=(15000),nor=(\"next-seg.mp4\"),sta=p",
  "CMCD-Object": "br=(3000;v),d=4000,ot=v,tb=(6000;v)",
  "CMCD-Status": "rtp=12000",
  "CMCD-Session": "cid=\"content-id-123\",sf=d,sid=\"session-id-123\",st=v,v=2"
}

const SPEC_EXAMPLES = [
  { section: "3.3", mode: "body", input: "bl=11200,br=67,d=4011,dl=11200,mtp=42900,nor=\"bbb_a64k_5.m4a\",ot=a,rtp=200,sf=d,sid=\"31b090a2-def1-44f9-87f8-4f8213c7bf63\",st=v,tb=67\nbl=41400,br=67,d=4011,dl=41400,mtp=60100,nor=\"bbb_a64k_6.m4a\",ot=a,rtp=100,sf=d,sid=\"e871f4ee-7945-4001-aae1-ca280f4717df\",st=v,tb=67\nbl=53400,br=67,d=4011,dl=53400,mtp=64500,nor=\"bbb_a64k_7.m4a\",ot=a,rtp=100,sf=d,sid=\"e871f4ee-7945-4001-aae1-ca280f4717df\",st=v,tb=67", expected: [{"bl":11200,"br":67,"d":4011,"dl":11200,"mtp":42900,"nor":"bbb_a64k_5.m4a","ot":"a","rtp":200,"sf":"d","sid":"31b090a2-def1-44f9-87f8-4f8213c7bf63","st":"v","tb":67},{"bl":41400,"br":67,"d":4011,"dl":41400,"mtp":60100,"nor":"bbb_a64k_6.m4a","ot":"a","rtp":100,"sf":"d","sid":"e871f4ee-7945-4001-aae1-ca280f4717df","st":"v","tb":67},{"bl":53400,"br":67,"d":4011,"dl":53400,"mtp":64500,"nor":"bbb_a64k_7.m4a","ot":"a","rtp":100,"sf":"d","sid":"e871f4ee-7945-4001-aae1-ca280f4717df","st":"v","tb":67}] },
  { section: "8.1.1", mode: "raw", input: "bl=(2000),br=(3000;v),cid=\"content-id-123\",d=4000,dl=1000,mtp=(15000),nor=(\"next-seg.mp4\"),ot=v,rtp=12000,sf=d,sid=\"session-id-123\",st=v,sta=p,tb=(6000;v),v=2", expected: {"bl":[2000],"br":[{"value":3000,"params":{"v":true}}],"cid":"content-id-123","d":4000,"dl":1000,"mtp":[15000],"nor":["next-seg.mp4"],"ot":"v","rtp":12000,"sf":"d","sid":"session-id-123","st":"v","sta":"p","tb":[{"value":6000,"params":{"v":true}}],"v":2} },
  { section: "8.1.1", mode: "query", input: "CMCD=bl%3D%282000%29%2Cbr%3D%283000%3Bv%29%2Ccid%3D%22content-id-123%22%2Cd%3D4000%2Cdl%3D1000%2Cmtp%3D%2815000%29%2Cnor%3D%28%22next-seg.mp4%22%29%2Cot%3Dv%2Crtp%3D12000%2Csf%3Dd%2Csid%3D%22session-id-123%22%2Cst%3Dv%2Csta%3Dp%2Ctb%3D%286000%3Bv%29%2Cv%3D2", expected: {"bl":[2000],"br":[{"value":3000,"params":{"v":true}}],"cid":"content-id-123","d":4000,"dl":1000,"mtp":[15000],"nor":["next-seg.mp4"],"ot":"v","rtp":12000,"sf":"d","sid":"session-id-123","st":"v","sta":"p","tb":[{"value":6000,"params":{"v":true}}],"v":2} },
  { section: "8.1.1", mode: "headers", input: {"CMCD-Request":"bl=(2000),dl=1000,mtp=(15000),nor=(\"next-seg.mp4\"),sta=p","CMCD-Object":"br=(3000;v),d=4000,ot=v,tb=(6000;v)","CMCD-Status":"rtp=12000","CMCD-Session":"cid=\"content-id-123\",sf=d,sid=\"session-id-123\",st=v,v=2"}, expected: {"br":[{"value":3000,"params":{"v":true}}],"d":4000,"ot":"v","tb":[{"value":6000,"params":{"v":true}}],"bl":[2000],"dl":1000,"mtp":[15000],"nor":["next-seg.mp4"],"sta":"p","cid":"content-id-123","sf":"d","sid":"session-id-123","st":"v","v":2,"rtp":12000} },
  { section: "8.1.2", mode: "raw", input: "bl=(2000),br=(320),cid=\"content-id-123\",d=2000,mtp=(15000),ot=a,sid=\"session-id-123\",st=v,v=2", expected: {"bl":[2000],"br":[320],"cid":"content-id-123","d":2000,"mtp":[15000],"ot":"a","sid":"session-id-123","st":"v","v":2} },
  { section: "8.1.2", mode: "query", input: "CMCD=bl%3D%282000%29%2Cbr%3D%28320%29%2Ccid%3D%22content-id-123%22%2Cd%3D2000%2Cmtp%3D%2815000%29%2Cot%3Da%2Csid%3D%22session-id-123%22%2Cst%3Dv%2Cv%3D2", expected: {"bl":[2000],"br":[320],"cid":"content-id-123","d":2000,"mtp":[15000],"ot":"a","sid":"session-id-123","st":"v","v":2} },
  { section: "8.1.2", mode: "headers", input: {"CMCD-Request":"bl=(2000),mtp=(15000)","CMCD-Object":"br=(320),d=2000,ot=a","CMCD-Session":"cid=\"content-id-123\",sid=\"session-id-123\",st=v,v=2"}, expected: {"br":[320],"d":2000,"ot":"a","bl":[2000],"mtp":[15000],"cid":"content-id-123","sid":"session-id-123","st":"v","v":2} },
  { section: "8.1.3", mode: "raw", input: "cid=\"content-id-123\",sid=\"session-id-123\",v=2", expected: {"cid":"content-id-123","sid":"session-id-123","v":2} },
  { section: "8.1.3", mode: "query", input: "CMCD=cid%3D%22content-id-123%22%2Csid%3D%22session-id-123%22%2Cv%3D2", expected: {"cid":"content-id-123","sid":"session-id-123","v":2} },
  { section: "8.1.3", mode: "headers", input: {"CMCD-Session":"cid=\"content-id-123\",sid=\"session-id-123\",v=2"}, expected: {"cid":"content-id-123","sid":"session-id-123","v":2} },
  { section: "8.1.4", mode: "raw", input: "cid=\"content-id-123\",ot=m,sf=d,sid=\"session-id-123\",st=v,su,v=2", expected: {"cid":"content-id-123","ot":"m","sf":"d","sid":"session-id-123","st":"v","su":true,"v":2} },
  { section: "8.1.4", mode: "query", input: "CMCD=cid%3D%22content-id-123%22%2Cot%3Dm%2Csf%3Dd%2Csid%3D%22session-id-123%22%2Cst%3Dv%2Csu%2Cv%3D2", expected: {"cid":"content-id-123","ot":"m","sf":"d","sid":"session-id-123","st":"v","su":true,"v":2} },
  { section: "8.1.4", mode: "headers", input: {"CMCD-Request":"su","CMCD-Object":"ot=m","CMCD-Session":"cid=\"content-id-123\",sf=d,sid=\"session-id-123\",st=v,v=2"}, expected: {"ot":"m","su":true,"cid":"content-id-123","sf":"d","sid":"session-id-123","st":"v","v":2} },
  { section: "8.1.4", mode: "raw", input: "bl=(0),br=(3000;v),cid=\"content-id-123\",mtp=(15000),nor=(\"seg-1.m4v\" \"seg-2.m4v\"),ot=i,sid=\"session-id-123\",st=v,sta=s,su,v=2", expected: {"bl":[0],"br":[{"value":3000,"params":{"v":true}}],"cid":"content-id-123","mtp":[15000],"nor":["seg-1.m4v","seg-2.m4v"],"ot":"i","sid":"session-id-123","st":"v","sta":"s","su":true,"v":2} },
  { section: "8.1.4", mode: "query", input: "CMCD=bl%3D%280%29%2Cbr%3D%283000%3Bv%29%2Ccid%3D%22content-id-123%22%2Cmtp%3D%2815000%29%2Cnor%3D%28%22seg-1.m4v%22%20%22seg-2.m4v%22%29%2Cot%3Di%2Csid%3D%22session-id-123%22%2Cst%3Dv%2Csta%3Ds%2Csu%2Cv%3D2", expected: {"bl":[0],"br":[{"value":3000,"params":{"v":true}}],"cid":"content-id-123","mtp":[15000],"nor":["seg-1.m4v","seg-2.m4v"],"ot":"i","sid":"session-id-123","st":"v","sta":"s","su":true,"v":2} },
  { section: "8.1.4", mode: "headers", input: {"CMCD-Request":"bl=(0),mtp=(15000),nor=(\"seg-1.m4v\" \"seg-2.m4v\"),sta=s,su","CMCD-Object":"br=(3000;v),ot=i","CMCD-Session":"cid=\"content-id-123\",sid=\"session-id-123\",st=v,v=2"}, expected: {"br":[{"value":3000,"params":{"v":true}}],"ot":"i","bl":[0],"mtp":[15000],"nor":["seg-1.m4v","seg-2.m4v"],"sta":"s","su":true,"cid":"content-id-123","sid":"session-id-123","st":"v","v":2} },
  { section: "8.1.4", mode: "raw", input: "bl=(0),br=(3000;v),cid=\"content-id-123\",d=4000,mtp=(15000),nor=(\"seg-2.m4v\" \"seg-3.m4v\"),ot=v,sid=\"session-id-123\",st=v,sta=s,su,v=2", expected: {"bl":[0],"br":[{"value":3000,"params":{"v":true}}],"cid":"content-id-123","d":4000,"mtp":[15000],"nor":["seg-2.m4v","seg-3.m4v"],"ot":"v","sid":"session-id-123","st":"v","sta":"s","su":true,"v":2} },
  { section: "8.1.4", mode: "query", input: "CMCD=bl%3D%280%29%2Cbr%3D%283000%3Bv%29%2Ccid%3D%22content-id-123%22%2Cd%3D4000%2Cmtp%3D%2815000%29%2Cnor%3D%28%22seg-2.m4v%22%20%22seg-3.m4v%22%29%2Cot%3Dv%2Csid%3D%22session-id-123%22%2Cst%3Dv%2Csta%3Ds%2Csu%2Cv%3D2", expected: {"bl":[0],"br":[{"value":3000,"params":{"v":true}}],"cid":"content-id-123","d":4000,"mtp":[15000],"nor":["seg-2.m4v","seg-3.m4v"],"ot":"v","sid":"session-id-123","st":"v","sta":"s","su":true,"v":2} },
  { section: "8.1.4", mode: "headers", input: {"CMCD-Request":"bl=(0),mtp=(15000),nor=(\"seg-2.m4v\" \"seg-3.m4v\"),sta=s,su","CMCD-Object":"br=(3000;v),d=4000,ot=v","CMCD-Session":"cid=\"content-id-123\",sid=\"session-id-123\",st=v,v=2"}, expected: {"br":[{"value":3000,"params":{"v":true}}],"d":4000,"ot":"v","bl":[0],"mtp":[15000],"nor":["seg-2.m4v","seg-3.m4v"],"sta":"s","su":true,"cid":"content-id-123","sid":"session-id-123","st":"v","v":2} },
  { section: "8.1.4", mode: "raw", input: "bl=(4000),br=(3000;v),cid=\"content-id-123\",d=4000,msd=200,mtp=(15000),nor=(\"seg-3.m4v\" \"seg-4.m4v\"),ot=v,sid=\"session-id-123\",st=v,sta=p,v=2", expected: {"bl":[4000],"br":[{"value":3000,"params":{"v":true}}],"cid":"content-id-123","d":4000,"msd":200,"mtp":[15000],"nor":["seg-3.m4v","seg-4.m4v"],"ot":"v","sid":"session-id-123","st":"v","sta":"p","v":2} },
  { section: "8.1.4", mode: "query", input: "CMCD=bl%3D%284000%29%2Cbr%3D%283000%3Bv%29%2Ccid%3D%22content-id-123%22%2Cd%3D4000%2Cmsd%3D200%2Cmtp%3D%2815000%29%2Cnor%3D%28%22seg-3.m4v%22%20%22seg-4.m4v%22%29%2Cot%3Dv%2Csid%3D%22session-id-123%22%2Cst%3Dv%2Csta%3Dp%2Cv%3D2", expected: {"bl":[4000],"br":[{"value":3000,"params":{"v":true}}],"cid":"content-id-123","d":4000,"msd":200,"mtp":[15000],"nor":["seg-3.m4v","seg-4.m4v"],"ot":"v","sid":"session-id-123","st":"v","sta":"p","v":2} },
  { section: "8.1.4", mode: "headers", input: {"CMCD-Request":"bl=(4000),mtp=(15000),nor=(\"seg-3.m4v\" \"seg-4.m4v\"),sta=p","CMCD-Object":"br=(3000;v),d=4000,ot=v","CMCD-Session":"cid=\"content-id-123\",msd=200,sid=\"session-id-123\",st=v,v=2"}, expected: {"br":[{"value":3000,"params":{"v":true}}],"d":4000,"ot":"v","bl":[4000],"mtp":[15000],"nor":["seg-3.m4v","seg-4.m4v"],"sta":"p","cid":"content-id-123","msd":200,"sid":"session-id-123","st":"v","v":2} },
  { section: "8.1.5", mode: "raw", input: "cid=\"content-id-123\",ec=(\"CODEC_NOT_SUPPORTED\"),sid=\"session-id-123\",sta=p,v=2", expected: {"cid":"content-id-123","ec":["CODEC_NOT_SUPPORTED"],"sid":"session-id-123","sta":"p","v":2} },
  { section: "8.1.5", mode: "query", input: "CMCD=cid%3D%22content-id-123%22%2Cec%3D%28%22CODEC_NOT_SUPPORTED%22%29%2Csid%3D%22session-id-123%22%2Csta%3Dp%2Cv%3D2", expected: {"cid":"content-id-123","ec":["CODEC_NOT_SUPPORTED"],"sid":"session-id-123","sta":"p","v":2} },
  { section: "8.1.5", mode: "headers", input: {"CMCD-Request":"sta=p","CMCD-Status":"ec=(\"CODEC_NOT_SUPPORTED\")","CMCD-Session":"cid=\"content-id-123\",sid=\"session-id-123\",v=2"}, expected: {"sta":"p","cid":"content-id-123","sid":"session-id-123","v":2,"ec":["CODEC_NOT_SUPPORTED"]} },
  { section: "8.1.5", mode: "raw", input: "cid=\"content-id-123\",ec=(\"DRM_NOT_SUPPORTED\" \"PLAYBACK_FAILED\"),sid=\"session-id-123\",sta=f,v=2", expected: {"cid":"content-id-123","ec":["DRM_NOT_SUPPORTED","PLAYBACK_FAILED"],"sid":"session-id-123","sta":"f","v":2} },
  { section: "8.1.5", mode: "query", input: "CMCD=cid%3D%22content-id-123%22%2Cec%3D%28%22DRM_NOT_SUPPORTED%22%20%22PLAYBACK_FAILED%22%29%2Csid%3D%22session-id-123%22%2Csta%3Df%2Cv%3D2", expected: {"cid":"content-id-123","ec":["DRM_NOT_SUPPORTED","PLAYBACK_FAILED"],"sid":"session-id-123","sta":"f","v":2} },
  { section: "8.1.5", mode: "headers", input: {"CMCD-Request":"sta=f","CMCD-Status":"ec=(\"DRM_NOT_SUPPORTED\" \"PLAYBACK_FAILED\")","CMCD-Session":"cid=\"content-id-123\",sid=\"session-id-123\",v=2"}, expected: {"sta":"f","cid":"content-id-123","sid":"session-id-123","v":2,"ec":["DRM_NOT_SUPPORTED","PLAYBACK_FAILED"]} },
  { section: "8.1.6", mode: "raw", input: "bl=(0),bs,cid=\"content-id-123\",ot=v,sid=\"session-id-123\",sta=r,v=2", expected: {"bl":[0],"bs":true,"cid":"content-id-123","ot":"v","sid":"session-id-123","sta":"r","v":2} },
  { section: "8.1.6", mode: "query", input: "CMCD=bl%3D%280%29%2Cbs%2Ccid%3D%22content-id-123%22%2Cot%3Dv%2Csid%3D%22session-id-123%22%2Csta%3Dr%2Cv%3D2", expected: {"bl":[0],"bs":true,"cid":"content-id-123","ot":"v","sid":"session-id-123","sta":"r","v":2} },
  { section: "8.1.6", mode: "headers", input: {"CMCD-Request":"bl=(0),sta=r","CMCD-Object":"ot=v","CMCD-Status":"bs","CMCD-Session":"cid=\"content-id-123\",sid=\"session-id-123\",v=2"}, expected: {"ot":"v","bl":[0],"sta":"r","cid":"content-id-123","sid":"session-id-123","v":2,"bs":true} },
  { section: "8.1.6", mode: "raw", input: "bl=(0;v 2000;a),bs,cid=\"content-id-123\",ot=v,sid=\"session-id-123\",sta=r,v=2", expected: {"bl":[{"value":0,"params":{"v":true}},{"value":2000,"params":{"a":true}}],"bs":true,"cid":"content-id-123","ot":"v","sid":"session-id-123","sta":"r","v":2} },
  { section: "8.1.6", mode: "query", input: "CMCD=bl%3D%280%3Bv%202000%3Ba%29%2Cbs%2Ccid%3D%22content-id-123%22%2Cot%3Dv%2Csid%3D%22session-id-123%22%2Csta%3Dr%2Cv%3D2", expected: {"bl":[{"value":0,"params":{"v":true}},{"value":2000,"params":{"a":true}}],"bs":true,"cid":"content-id-123","ot":"v","sid":"session-id-123","sta":"r","v":2} },
  { section: "8.1.6", mode: "headers", input: {"CMCD-Request":"bl=(0;v 2000;a),sta=r","CMCD-Object":"ot=v","CMCD-Status":"bs","CMCD-Session":"cid=\"content-id-123\",sid=\"session-id-123\",v=2"}, expected: {"ot":"v","bl":[{"value":0,"params":{"v":true}},{"value":2000,"params":{"a":true}}],"sta":"r","cid":"content-id-123","sid":"session-id-123","v":2,"bs":true} },
  { section: "8.1.7", mode: "raw", input: "cid=\"movie-123\",ot=v,sid=\"session-common-1\",v=2", expected: {"cid":"movie-123","ot":"v","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "query", input: "CMCD=cid%3D%22movie-123%22%2Cot%3Dv%2Csid%3D%22session-common-1%22%2Cv%3D2", expected: {"cid":"movie-123","ot":"v","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "headers", input: {"CMCD-Object":"ot=v","CMCD-Session":"cid=\"movie-123\",sid=\"session-common-1\",v=2"}, expected: {"ot":"v","cid":"movie-123","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "raw", input: "cid=\"ad-555\",nr,ot=v,sid=\"session-common-1\",v=2", expected: {"cid":"ad-555","nr":true,"ot":"v","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "query", input: "CMCD=cid%3D%22ad-555%22%2Cnr%2Cot%3Dv%2Csid%3D%22session-common-1%22%2Cv%3D2", expected: {"cid":"ad-555","nr":true,"ot":"v","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "headers", input: {"CMCD-Object":"ot=v","CMCD-Status":"nr","CMCD-Session":"cid=\"ad-555\",sid=\"session-common-1\",v=2"}, expected: {"ot":"v","cid":"ad-555","sid":"session-common-1","v":2,"nr":true} },
  { section: "8.1.7", mode: "raw", input: "cid=\"movie-123\",nr,ot=v,sid=\"session-common-1\",v=2", expected: {"cid":"movie-123","nr":true,"ot":"v","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "query", input: "CMCD=cid%3D%22movie-123%22%2Cnr%2Cot%3Dv%2Csid%3D%22session-common-1%22%2Cv%3D2", expected: {"cid":"movie-123","nr":true,"ot":"v","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "headers", input: {"CMCD-Object":"ot=v","CMCD-Status":"nr","CMCD-Session":"cid=\"movie-123\",sid=\"session-common-1\",v=2"}, expected: {"ot":"v","cid":"movie-123","sid":"session-common-1","v":2,"nr":true} },
  { section: "8.1.7", mode: "raw", input: "cid=\"ad-555\",ot=v,sid=\"session-common-1\",v=2", expected: {"cid":"ad-555","ot":"v","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "query", input: "CMCD=cid%3D%22ad-555%22%2Cot%3Dv%2Csid%3D%22session-common-1%22%2Cv%3D2", expected: {"cid":"ad-555","ot":"v","sid":"session-common-1","v":2} },
  { section: "8.1.7", mode: "headers", input: {"CMCD-Object":"ot=v","CMCD-Session":"cid=\"ad-555\",sid=\"session-common-1\",v=2"}, expected: {"ot":"v","cid":"ad-555","sid":"session-common-1","v":2} },
  { section: "8.1.8", mode: "raw", input: "bg,bl=(2100;v 1800;a),br=(3000;v 164;a),bs,bsa=(3;v),bsd=(1200;v 100;a),bsda=(4150;v 300;a),cid=\"content-id-123\",cs=\"g48djn236sk2\",d=4000,dfa=32,dl=1000,ec=(\"2001\"),lb=(500;v 32;a),ltc=13500,msd=1700,mtp=(15000;v 6000;a),nor=(\"next-seg.mp4\"),nr,ot=v,pb=(2000;v 164;a),pr=1.1,pt=632782,rtp=12000,sf=d,sid=\"session-id-123\",sn=129,st=l,sta=p,su,tb=(6000;v 350;a),tbl=(2000;v 2000;a),tpb=(5000;v 164;a),v=2", expected: {"bg":true,"bl":[{"value":2100,"params":{"v":true}},{"value":1800,"params":{"a":true}}],"br":[{"value":3000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"bs":true,"bsa":[{"value":3,"params":{"v":true}}],"bsd":[{"value":1200,"params":{"v":true}},{"value":100,"params":{"a":true}}],"bsda":[{"value":4150,"params":{"v":true}},{"value":300,"params":{"a":true}}],"cid":"content-id-123","cs":"g48djn236sk2","d":4000,"dfa":32,"dl":1000,"ec":["2001"],"lb":[{"value":500,"params":{"v":true}},{"value":32,"params":{"a":true}}],"ltc":13500,"msd":1700,"mtp":[{"value":15000,"params":{"v":true}},{"value":6000,"params":{"a":true}}],"nor":["next-seg.mp4"],"nr":true,"ot":"v","pb":[{"value":2000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"pr":1.1,"pt":632782,"rtp":12000,"sf":"d","sid":"session-id-123","sn":129,"st":"l","sta":"p","su":true,"tb":[{"value":6000,"params":{"v":true}},{"value":350,"params":{"a":true}}],"tbl":[{"value":2000,"params":{"v":true}},{"value":2000,"params":{"a":true}}],"tpb":[{"value":5000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"v":2} },
  { section: "8.1.8", mode: "query", input: "CMCD=bg%2Cbl%3D%282100%3Bv%201800%3Ba%29%2Cbr%3D%283000%3Bv%20164%3Ba%29%2Cbs%2Cbsa%3D%283%3Bv%29%2Cbsd%3D%281200%3Bv%20100%3Ba%29%2Cbsda%3D%284150%3Bv%20300%3Ba%29%2Ccid%3D%22content-id-123%22%2Ccs%3D%22g48djn236sk2%22%2Cd%3D4000%2Cdfa%3D32%2Cdl%3D1000%2Cec%3D%28%222001%22%29%2Clb%3D%28500%3Bv%2032%3Ba%29%2Cltc%3D13500%2Cmsd%3D1700%2Cmtp%3D%2815000%3Bv%206000%3Ba%29%2Cnor%3D%28%22next-seg.mp4%22%29%2Cnr%2Cot%3Dv%2Cpb%3D%282000%3Bv%20164%3Ba%29%2Cpr%3D1.1%2Cpt%3D632782%2Crtp%3D12000%2Csf%3Dd%2Csid%3D%22session-id-123%22%2Csn%3D129%2Cst%3Dl%2Csta%3Dp%2Csu%2Ctb%3D%286000%3Bv%20350%3Ba%29%2Ctbl%3D%282000%3Bv%202000%3Ba%29%2Ctpb%3D%285000%3Bv%20164%3Ba%29%2Cv%3D2", expected: {"bg":true,"bl":[{"value":2100,"params":{"v":true}},{"value":1800,"params":{"a":true}}],"br":[{"value":3000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"bs":true,"bsa":[{"value":3,"params":{"v":true}}],"bsd":[{"value":1200,"params":{"v":true}},{"value":100,"params":{"a":true}}],"bsda":[{"value":4150,"params":{"v":true}},{"value":300,"params":{"a":true}}],"cid":"content-id-123","cs":"g48djn236sk2","d":4000,"dfa":32,"dl":1000,"ec":["2001"],"lb":[{"value":500,"params":{"v":true}},{"value":32,"params":{"a":true}}],"ltc":13500,"msd":1700,"mtp":[{"value":15000,"params":{"v":true}},{"value":6000,"params":{"a":true}}],"nor":["next-seg.mp4"],"nr":true,"ot":"v","pb":[{"value":2000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"pr":1.1,"pt":632782,"rtp":12000,"sf":"d","sid":"session-id-123","sn":129,"st":"l","sta":"p","su":true,"tb":[{"value":6000,"params":{"v":true}},{"value":350,"params":{"a":true}}],"tbl":[{"value":2000,"params":{"v":true}},{"value":2000,"params":{"a":true}}],"tpb":[{"value":5000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"v":2} },
  { section: "8.1.8", mode: "headers", input: {"CMCD-Request":"bl=(2100;v 1800;a),cs=\"g48djn236sk2\",dfa=32,dl=1000,ltc=13500,mtp=(15000;v 6000;a),nor=(\"next-seg.mp4\"),pb=(2000;v 164;a),sn=129,sta=p,su,tbl=(2000;v 2000;a)","CMCD-Object":"br=(3000;v 164;a),d=4000,lb=(500;v 32;a),ot=v,tb=(6000;v 350;a),tpb=(5000;v 164;a)","CMCD-Status":"bg,bs,bsa=(3;v),bsd=(1200;v 100;a),bsda=(4150;v 300;a),ec=(\"2001\"),nr,pr=1.1,pt=632782,rtp=12000","CMCD-Session":"cid=\"content-id-123\",msd=1700,sf=d,sid=\"session-id-123\",st=l,v=2"}, expected: {"br":[{"value":3000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"d":4000,"lb":[{"value":500,"params":{"v":true}},{"value":32,"params":{"a":true}}],"ot":"v","tb":[{"value":6000,"params":{"v":true}},{"value":350,"params":{"a":true}}],"tpb":[{"value":5000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"bl":[{"value":2100,"params":{"v":true}},{"value":1800,"params":{"a":true}}],"cs":"g48djn236sk2","dfa":32,"dl":1000,"ltc":13500,"mtp":[{"value":15000,"params":{"v":true}},{"value":6000,"params":{"a":true}}],"nor":["next-seg.mp4"],"pb":[{"value":2000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"sn":129,"sta":"p","su":true,"tbl":[{"value":2000,"params":{"v":true}},{"value":2000,"params":{"a":true}}],"cid":"content-id-123","msd":1700,"sf":"d","sid":"session-id-123","st":"l","v":2,"bg":true,"bs":true,"bsa":[{"value":3,"params":{"v":true}}],"bsd":[{"value":1200,"params":{"v":true}},{"value":100,"params":{"a":true}}],"bsda":[{"value":4150,"params":{"v":true}},{"value":300,"params":{"a":true}}],"ec":["2001"],"nr":true,"pr":1.1,"pt":632782,"rtp":12000} },
  { section: "8.2.1", mode: "body", input: "e=t,ts=1764752400000,v=2", expected: [{"e":"t","ts":1764752400000,"v":2}] },
  { section: "8.2.2", mode: "body", input: "bl=(0),cid=\"content-id-123\",e=t,h=\"example.com\",pt=0,sid=\"session-id-123\",sn=1,sta=s,su,ts=1764752400000,v=2", expected: [{"bl":[0],"cid":"content-id-123","e":"t","h":"example.com","pt":0,"sid":"session-id-123","sn":1,"sta":"s","su":true,"ts":1764752400000,"v":2}] },
  { section: "8.2.2", mode: "body", input: "bl=(6000),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),msd=812,mtp=(87000;v 49000;a),pb=(4200;v 256;a),pt=29188,sf=d,sid=\"session-id-123\",sn=2,st=v,sta=p,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752430000,v=2", expected: [{"bl":[6000],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"msd":812,"mtp":[{"value":87000,"params":{"v":true}},{"value":49000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pt":29188,"sf":"d","sid":"session-id-123","sn":2,"st":"v","sta":"p","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752430000,"v":2}] },
  { section: "8.2.2", mode: "body", input: "bl=(3200),br=(4200;v 256;a),bs,bsd=(720;v),cid=\"content-id-123\",e=t,ec=(\"MEDIA_ERR_NETWORK\"),h=\"example.com\",lb=(523;v 64;a),mtp=(89000;v 52000;a),pb=(4200;v 256;a),pt=59188,sf=d,sid=\"session-id-123\",sn=3,st=v,sta=p,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752460000,v=2", expected: [{"bl":[3200],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"bs":true,"bsd":[{"value":720,"params":{"v":true}}],"cid":"content-id-123","e":"t","ec":["MEDIA_ERR_NETWORK"],"h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":89000,"params":{"v":true}},{"value":52000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pt":59188,"sf":"d","sid":"session-id-123","sn":3,"st":"v","sta":"p","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752460000,"v":2}] },
  { section: "8.2.2", mode: "body", input: "bl=(6000),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),mtp=(81000;v 55000;a),pb=(4200;v 256;a),pt=89188,sf=d,sid=\"session-id-123\",sn=4,st=v,sta=p,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752490000,v=2", expected: [{"bl":[6000],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":81000,"params":{"v":true}},{"value":55000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pt":89188,"sf":"d","sid":"session-id-123","sn":4,"st":"v","sta":"p","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752490000,"v":2}] },
  { section: "8.2.2", mode: "body", input: "bl=(0),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),mtp=(82000;v 55000;a),pb=(4200;v 256;a),pr=0,pt=111000, sf=d, sid=\"session-id-123\",sn=5,st=v,sta=e,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752520000,v=2", expected: [{"bl":[0],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":82000,"params":{"v":true}},{"value":55000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pr":0,"pt":111000,"sf":"d","sid":"session-id-123","sn":5,"st":"v","sta":"e","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752520000,"v":2}] },
  { section: "8.2.2", mode: "body", input: "bl=(0),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),mtp=(82000;v 52000;a),pb=(4200;v 256;a),pr=0,pt=111000, sf=d, sid=\"session-id-123\",sn=6,st=v,sta=e,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752550000,v=2", expected: [{"bl":[0],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":82000,"params":{"v":true}},{"value":52000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pr":0,"pt":111000,"sf":"d","sid":"session-id-123","sn":6,"st":"v","sta":"e","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752550000,"v":2}] },
  { section: "8.2.2", mode: "body", input: "bl=(0),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),mtp=(82000;v 52000;a),pb=(4200;v 256;a),pr=0,pt=111000, sf=d, sid=\"session-id-123\",sn=7,st=v,sta=e,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752580000,v=2", expected: [{"bl":[0],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":82000,"params":{"v":true}},{"value":52000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pr":0,"pt":111000,"sf":"d","sid":"session-id-123","sn":7,"st":"v","sta":"e","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752580000,"v":2}] },
  { section: "8.2.3", mode: "body", input: "cid=\"bbb\",cmsdd=\"ZXRwPTEyNTAwO3J0dD0zNTttYj02MDAwO3JkPTIwMA==\",cmsds=\"c2lkPSI5YTNiLTIxY2QiO2JyPTQ1MDA7ZD00MDAwO290PXY7c3Q9dg==\",e=rr,nor=(\"video/segment-6.m4v\"),ot=v,rc=200,sid=\"session1\",ts=1763657019723,ttfb=180,ttlb=200,url=\"video/segment-5.m4v\",v=2", expected: [{"cid":"bbb","cmsdd":"ZXRwPTEyNTAwO3J0dD0zNTttYj02MDAwO3JkPTIwMA==","cmsds":"c2lkPSI5YTNiLTIxY2QiO2JyPTQ1MDA7ZD00MDAwO290PXY7c3Q9dg==","e":"rr","nor":["video/segment-6.m4v"],"ot":"v","rc":200,"sid":"session1","ts":1763657019723,"ttfb":180,"ttlb":200,"url":"video/segment-5.m4v","v":2}] },
  { section: "8.2.4", mode: "body", input: "cid=\"content-id-123\",e=e,ec=(\"CODEC_NOT_SUPPORTED\"),sid=\"session-id-123\",ts=1764269150213,v=2", expected: [{"cid":"content-id-123","e":"e","ec":["CODEC_NOT_SUPPORTED"],"sid":"session-id-123","ts":1764269150213,"v":2}] },
  { section: "8.2.5", mode: "body", input: "cid=\"content-id-123\",e=ps,sid=\"session-id-123\",sta=r,ts=1764269150889,v=2", expected: [{"cid":"content-id-123","e":"ps","sid":"session-id-123","sta":"r","ts":1764269150889,"v":2}] },
  { section: "8.2.5", mode: "body", input: "bs,bsd=(1500),cid=\"content-id-123\",e=ps,sid=\"session-id-123\",sta=p,ts=1764269150112,v=2", expected: [{"bs":true,"bsd":[1500],"cid":"content-id-123","e":"ps","sid":"session-id-123","sta":"p","ts":1764269150112,"v":2}] },
  { section: "8.2.6", mode: "body", input: "bl=(0),cid=\"content-id-123\",e=ps,pt=30000,sid=\"session-id-123\",sta=k,ts=1764269150529,v=2", expected: [{"bl":[0],"cid":"content-id-123","e":"ps","pt":30000,"sid":"session-id-123","sta":"k","ts":1764269150529,"v":2}] },
  { section: "8.2.7", mode: "body", input: "cid=\"ad-content-555\",e=sk,sid=\"session-id-123\",ts=1764269150076,v=2", expected: [{"cid":"ad-content-555","e":"sk","sid":"session-id-123","ts":1764269150076,"v":2}] },
  { section: "8.2.8", mode: "body", input: "cid=\"movie-123\",e=abs,nr,sid=\"session-id-123\",ts=1764269150186,v=2", expected: [{"cid":"movie-123","e":"abs","nr":true,"sid":"session-id-123","ts":1764269150186,"v":2}] },
  { section: "8.2.8", mode: "body", input: "cid=\"ad-001\",e=as,sid=\"session-id-123\",ts=1764269150934,v=2", expected: [{"cid":"ad-001","e":"as","sid":"session-id-123","ts":1764269150934,"v":2}] },
  { section: "8.2.8", mode: "body", input: "cid=\"ad-001\",e=ae,nr,sid=\"session-id-123\",ts=1764269170901,v=2", expected: [{"cid":"ad-001","e":"ae","nr":true,"sid":"session-id-123","ts":1764269170901,"v":2}] },
  { section: "8.2.8", mode: "body", input: "cid=\"movie-123\",e=abe,sid=\"session-id-123\",ts=1764269170331,v=2", expected: [{"cid":"movie-123","e":"abe","sid":"session-id-123","ts":1764269170331,"v":2}] },
  { section: "8.2.9", mode: "body", input: "bg,bl=(2100;v 1800;a),br=(3000;v 164;a),bs,bsa=(3;v 1;a),bsd=(1200;v 100;a),bsda=(4150;v 350;a),cid=\"content-id-123\",cmsdd=\"IkNETkItM2FrMSI7ZXRwPTk2O3J0dD04\",cmsds=\"b3Q9dixzZj1oLHN0PXYsZD01MDAwLGJyPTIwMDA=\",cs=\"g48djn236sk2\",d=4000,dfa=32,dl=1000,e=rr,ec=(\"2001\"),h=\"example.com\",lb=(500;v 32;a) ,ltc=13500,msd=1700, mtp=(15000;v 6000;a), nor=(\"next-seg.mp4\"),nr,ot=v, pb=(2000;v 164;a),pr=1.1, pt=632782,rc=200,rtp=12000,sf=d,sid=\"session-id-123\",smrt=\"KCk7bj1PcmlnaW5BO3N5biwgKCk7bj1PcmlnaW5CO3Q9MTcwMDAwMDAwMTAwNjtmYj0zLCAoIDE7dD0xNzAwMDAwMDAxMDA1O2ZiPTEzO2xiPTE4IDA7dD0xNzAwMDAwMDAwMDAzO2M9MTAwMCApO249SW50ZXJtZWRpYXJ5O3Q9MTcwMDAwMDAwMDAwMjtmYj0xMDIy\",sn=129,st=l,sta=p,su,tb=(6000;v 350;a),tbl=(2000;v 2000;a),tpb=(5000;v 164;a),ts=1764677101751, ttfb=512,ttfbb=632,ttlb=4018,url=\"https://example.com/videosegment32.mp4\",v=2", expected: [{"bg":true,"bl":[{"value":2100,"params":{"v":true}},{"value":1800,"params":{"a":true}}],"br":[{"value":3000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"bs":true,"bsa":[{"value":3,"params":{"v":true}},{"value":1,"params":{"a":true}}],"bsd":[{"value":1200,"params":{"v":true}},{"value":100,"params":{"a":true}}],"bsda":[{"value":4150,"params":{"v":true}},{"value":350,"params":{"a":true}}],"cid":"content-id-123","cmsdd":"IkNETkItM2FrMSI7ZXRwPTk2O3J0dD04","cmsds":"b3Q9dixzZj1oLHN0PXYsZD01MDAwLGJyPTIwMDA=","cs":"g48djn236sk2","d":4000,"dfa":32,"dl":1000,"e":"rr","ec":["2001"],"h":"example.com","lb":[{"value":500,"params":{"v":true}},{"value":32,"params":{"a":true}}],"ltc":13500,"msd":1700,"mtp":[{"value":15000,"params":{"v":true}},{"value":6000,"params":{"a":true}}],"nor":["next-seg.mp4"],"nr":true,"ot":"v","pb":[{"value":2000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"pr":1.1,"pt":632782,"rc":200,"rtp":12000,"sf":"d","sid":"session-id-123","smrt":"KCk7bj1PcmlnaW5BO3N5biwgKCk7bj1PcmlnaW5CO3Q9MTcwMDAwMDAwMTAwNjtmYj0zLCAoIDE7dD0xNzAwMDAwMDAxMDA1O2ZiPTEzO2xiPTE4IDA7dD0xNzAwMDAwMDAwMDAzO2M9MTAwMCApO249SW50ZXJtZWRpYXJ5O3Q9MTcwMDAwMDAwMDAwMjtmYj0xMDIy","sn":129,"st":"l","sta":"p","su":true,"tb":[{"value":6000,"params":{"v":true}},{"value":350,"params":{"a":true}}],"tbl":[{"value":2000,"params":{"v":true}},{"value":2000,"params":{"a":true}}],"tpb":[{"value":5000,"params":{"v":true}},{"value":164,"params":{"a":true}}],"ts":1764677101751,"ttfb":512,"ttfbb":632,"ttlb":4018,"url":"https://example.com/videosegment32.mp4","v":2}] },
  { section: "8.3", mode: "body", input: "bl=(0),cid=\"content-id-123\",e=t,h=\"example.com\",pt=0,sid=\"session-id-123\",sn=1,sta=s,su,ts=1764752400000,v=2\nbl=(6000),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),msd=812,mtp=(87000;v 49000;a),pb=(4200;v 256;a),pt=29188,sf=d,sid=\"session-id-123\",sn=2,st=v,sta=p,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752430000,v=2\nbl=(3200),br=(4200;v 256;a),bs,bsd=(720;v),cid=\"content-id-123\",e=t,ec=(\"MEDIA_ERR_NETWORK\"),h=\"example.com\",lb=(523;v 64;a),mtp=(89000;v 52000;a),pb=(4200;v 256;a),pt=59188,sf=d,sid=\"session-id-123\",sn=3,st=v,sta=p,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752460000,v=2\nbl=(6000),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),mtp=(81000;v 55000;a),pb=(4200;v 256;a),pt=89188,sf=d,sid=\"session-id-123\",sn=4,st=v,sta=p,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752490000,v=2\nbl=(0),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),mtp=(82000;v 55000;a),pb=(4200;v 256;a),pr=0,pt=111000, sf=d, sid=\"session-id-123\",sn=5,st=v,sta=e,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752520000,v=2\nbl=(0),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),mtp=(82000;v 52000;a),pb=(4200;v 256;a),pr=0,pt=111000, sf=d, sid=\"session-id-123\",sn=6,st=v,sta=e,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752550000,v=2\nbl=(0),br=(4200;v 256;a),cid=\"content-id-123\",e=t,h=\"example.com\",lb=(523;v 64;a),mtp=(82000;v 52000;a),pb=(4200;v 256;a),pr=0,pt=111000, sf=d, sid=\"session-id-123\",sn=7,st=v,sta=e,tb=(4200;v 256;a),tpb=(4200;v 256;a),ts=1764752580000,v=2", expected: [{"bl":[0],"cid":"content-id-123","e":"t","h":"example.com","pt":0,"sid":"session-id-123","sn":1,"sta":"s","su":true,"ts":1764752400000,"v":2},{"bl":[6000],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"msd":812,"mtp":[{"value":87000,"params":{"v":true}},{"value":49000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pt":29188,"sf":"d","sid":"session-id-123","sn":2,"st":"v","sta":"p","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752430000,"v":2},{"bl":[3200],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"bs":true,"bsd":[{"value":720,"params":{"v":true}}],"cid":"content-id-123","e":"t","ec":["MEDIA_ERR_NETWORK"],"h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":89000,"params":{"v":true}},{"value":52000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pt":59188,"sf":"d","sid":"session-id-123","sn":3,"st":"v","sta":"p","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752460000,"v":2},{"bl":[6000],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":81000,"params":{"v":true}},{"value":55000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pt":89188,"sf":"d","sid":"session-id-123","sn":4,"st":"v","sta":"p","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752490000,"v":2},{"bl":[0],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":82000,"params":{"v":true}},{"value":55000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pr":0,"pt":111000,"sf":"d","sid":"session-id-123","sn":5,"st":"v","sta":"e","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752520000,"v":2},{"bl":[0],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":82000,"params":{"v":true}},{"value":52000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pr":0,"pt":111000,"sf":"d","sid":"session-id-123","sn":6,"st":"v","sta":"e","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752550000,"v":2},{"bl":[0],"br":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"cid":"content-id-123","e":"t","h":"example.com","lb":[{"value":523,"params":{"v":true}},{"value":64,"params":{"a":true}}],"mtp":[{"value":82000,"params":{"v":true}},{"value":52000,"params":{"a":true}}],"pb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"pr":0,"pt":111000,"sf":"d","sid":"session-id-123","sn":7,"st":"v","sta":"e","tb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"tpb":[{"value":4200,"params":{"v":true}},{"value":256,"params":{"a":true}}],"ts":1764752580000,"v":2}] },
] as const

describe("CTA-5004-B examples", () => {
  SPEC_EXAMPLES.forEach((example, i) => {
    it(`§${example.section} ${example.mode} #${i} decodes to the stored shape`, () => {
      const decodedOf = () => {
        if (example.mode === "raw") return parseCmcd(example.input)
        if (example.mode === "query") return cmcdFromRequest(`/s?${example.input}`, {})
        if (example.mode === "headers") return cmcdFromRequest("/s", example.input)
        return recordsOf(example.input)
      }
      expect(JSON.stringify(decodedOf())).toBe(JSON.stringify(example.expected))
    })
  })
})

describe("parseCmcd", () => {
  it("unescapes quotes and backslashes in strings", () => {
    expect(parseCmcd(String.raw`a="x\"y\\z",b=""`)).toEqual({ a: "x\"y\\z", b: "" })
  })

  it("parses negative integers and decimals", () => {
    expect(parseCmcd("a=-12,b=-1.5,c=0.001,d=1.000,e=0012.50")).toEqual({ a: -12, b: -1.5, c: 0.001, d: 1, e: 12.5 })
  })

  it("decodes -0 as 0", () => {
    expect(Object.is(parseCmcd("a=-0.0")?.a, 0)).toBe(true)
  })

  it("rounds decimals as Number() does", () => {
    for (const text of ["0.1", "2.675", "0.005", "123456789012.999", "-999999999999.001"]) {
      expect(parseCmcd(`a=${text}`)?.a, text).toBe(Number(text))
    }
  })

  it("allows 15 integer digits and 12.3 decimal digits", () => {
    expect(parseCmcd("a=999999999999999,b=000000000000001,c=123456789012.123"))
      .toEqual({ a: 999999999999999, b: 1, c: 123456789012.123 })
  })

  it("keeps : and / in tokens", () => {
    expect(parseCmcd("a=urn:x/y,b=*t,c=Tok")).toEqual({ a: "urn:x/y", b: "*t", c: "Tok" })
  })

  it("reads a key without a value as true, and ?0 / ?1 as booleans", () => {
    expect(parseCmcd("su,bs=?0,nr=?1,x=(?0 ?1)")).toEqual({ su: true, bs: false, nr: true, x: [false, true] })
  })

  it("keeps parameters on inner-list members and on bare keys", () => {
    expect(parseCmcd("br=(1500;v 128;a),nor=(\"a\" \"b\";r=\"0-\"),su;x=1,d=4000;v")).toEqual({
      br: [{ value: 1500, params: { v: true } }, { value: 128, params: { a: true } }],
      nor: ["a", { value: "b", params: { r: "0-" } }],
      su: { value: true, params: { x: 1 } },
      d: { value: 4000, params: { v: true } }
    })
  })

  it("keeps a token parameter value as a string", () => {
    expect(parseCmcd("a=1;x=tok,b=(2;y=*t)")).toEqual({
      a: { value: 1, params: { x: "tok" } },
      b: [{ value: 2, params: { y: "*t" } }]
    })
  })

  it("wraps every member when the inner list itself has parameters", () => {
    expect(JSON.stringify(parseCmcd("a=(1;x 2);p,b=();q")))
      .toBe("{\"a\":{\"value\":[{\"value\":1,\"params\":{\"x\":true}},{\"value\":2}],\"params\":{\"p\":true}},\"b\":{\"value\":[],\"params\":{\"q\":true}}}")
  })

  it("decodes an empty inner list as an empty array", () => {
    expect(parseCmcd("a=(),b=( )")).toEqual({ a: [], b: [] })
  })

  it("keeps a duplicate key's first position and last value", () => {
    expect(JSON.stringify(parseCmcd("a=1,b=2,a=(3)"))).toBe("{\"a\":[3],\"b\":2}")
    expect(parseCmcd("a=1;x;x=2")).toEqual({ a: { value: 1, params: { x: 2 } } })
  })

  it("accepts hyphenated custom keys", () => {
    expect(parseCmcd("com.example-key=\"v\",com.example-tok=t")).toEqual({ "com.example-key": "v", "com.example-tok": "t" })
  })

  it("allows OWS around commas, SP inside inner lists and after ;", () => {
    expect(parseCmcd(" a=1 ,\tb=( 1  2 ),c=1; x\t")).toEqual({ a: 1, b: [1, 2], c: { value: 1, params: { x: true } } })
  })

  it("accepts UTF-8 in strings", () => {
    expect(parseCmcd("sid=\"é😀\"")).toEqual({ sid: "é😀" })
  })

  it("decodes dates and byte sequences", () => {
    expect(parseCmcd("a=@-5,b=@999999999999999,c=:aGk=:,d=:aGk:,e=::,f=:aG==:")).toEqual({
      a: "1969-12-31T23:59:55.000Z",
      b: null,
      c: { 0: 104, 1: 105 },
      d: { 0: 104, 1: 105 },
      e: {},
      f: { 0: 104 }
    })
  })

  it("decodes empty input as an empty dictionary", () => {
    expect(parseCmcd("")).toEqual({})
    expect(parseCmcd("  ")).toEqual({})
  })

  it("returns null, without throwing, for a value that fails to parse", () => {
    const malformed = [
      "a=", "=1", "A=1", "1a=1", "_a=1", "a=1,", "a=1 , ", ",", "a=1,,b=2", "a=1 b=2", "a=1\tb=2",
      "a=(1", "a=(1 2", "a=(1,2)", "a=(1)(2)", "a=(1)x", "a=(\"a\"\"b\")", "a=1;", "a=1;V", "a=1;_x", "a=(1;v=)", "a=x;y=(1)",
      "a==1", "a=%tok", "a=%\"x\"", "a=__proto__", "a=tok\"x\"", "a=\"s\"x", "a=té", "a=\"unterminated", "a=\"\\n\"",
      "a=\"\t\"", "a=\"\u007f\"", "a=?", "a=?2", "a=?01", "a=-", "a=--1", "a=-a", "a=1x", "a=1.", "a=1.1.1", "a=1.1234",
      "a=1234567890123456", "a=1234567890123.1", "a=@", "a=@1.5", "a=:!!:", "a=:a:", "a=:aG=:", "a=:aGk==:", "a=:aGk"
    ]
    for (const text of malformed) expect(parseCmcd(text), text).toBeNull()
  })

  it("rejects whitespace RFC 8941 does not allow there", () => {
    for (const text of ["\ta=1", "\na=1", "a=1\n", "\u00a0a=1", "\ufeffa=1", "a=( \t1)", "a=1;\tx", "a=1,\u00a0b=2", "a=:aGk\t=:"]) {
      expect(parseCmcd(text), JSON.stringify(text)).toBeNull()
    }
  })
})

/** mulberry32 over a fixed seed: generated cases, and the same ones on every run. */
const randomOf = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const CASES = 200

const textOf = (random: () => number, alphabet: string, max: number) =>
  Array.from({ length: Math.floor(random() * (max + 1)) }, () => alphabet[Math.floor(random() * alphabet.length)]!).join("")

describe("parseCmcd properties", () => {
  it("never throws on any string", () => {
    const random = randomOf(1)
    for (let each = 0; each < CASES; each++) parseCmcd(textOf(random, "abz09=,;\"?:-.*()\\ \u00e9\u{1F600}%", 40))
  })
})

describe("cmcdFromRequest", () => {
  it("decodes the spec 8.1.1 query form", () => {
    expect(cmcdFromRequest(`http://o/v1/seg.m4s?${SPEC_8_1_1_QUERY}`, {})).toMatchObject({ sid: "session-id-123", sta: "p", bl: [2000], rtp: 12000, v: 2 })
  })

  it("decodes and merges the spec 8.1.1 header shards", () => {
    expect(cmcdFromRequest("/v1/seg.m4s", SPEC_8_1_1_HEADERS)).toMatchObject({ sid: "session-id-123", sta: "p", rtp: 12000, d: 4000, cid: "content-id-123" })
  })

  it("query and header forms decode to the same data", () => {
    expect(cmcdFromRequest("/x", SPEC_8_1_1_HEADERS)).toEqual(cmcdFromRequest(`/x?${SPEC_8_1_1_QUERY}`, {}))
  })

  it("returns null when the request carries no CMCD", () => {
    expect(cmcdFromRequest("http://o/v1/seg.m4s?foo=bar", {})).toBeNull()
  })

  it("reads the first CMCD query parameter with form decoding", () => {
    expect(cmcdFromRequest("/s?CMCD=sid%3D%22a+b%2Bc%22&CMCD=v%3D2", {})).toEqual({ sid: "a b+c" })
    expect(cmcdFromRequest("/s?CMCD=v%3D2#x", {})).toEqual({ v: 2 })
    expect(cmcdFromRequest("/s?cmcd=v%3D2", {})).toBeNull()
    expect(cmcdFromRequest("/s#?CMCD=v%3D2", {})).toBeNull()
  })

  it("matches shard names case-insensitively; Status, then Session, then Request, then Object wins a shared key", () => {
    expect(cmcdFromRequest("/s", { "cmcd-status": "k=4", "Cmcd-Session": "k=3", "CMCD-REQUEST": "k=2", "cmcd-object": "k=1" }))
      .toEqual({ k: 4 })
    expect(cmcdFromRequest("/s", { "cmcd-session": "k=3", "cmcd-request": "k=2", "cmcd-object": "k=1" })).toEqual({ k: 3 })
    expect(cmcdFromRequest("/s", { "cmcd-object": "k=1", "cmcd-request": "k=2" })).toEqual({ k: 2 })
  })

  it("lets header values override the query's", () => {
    expect(cmcdFromRequest("/s?CMCD=a%3D1%2Cb%3D1", { "cmcd-request": "a=2" })).toEqual({ a: 2, b: 1 })
  })

  it("ignores only the field that fails to parse, without throwing", () => {
    expect(cmcdFromRequest("/s?CMCD=a%3D", { "cmcd-request": "bl=(2000)", "cmcd-session": "sid=" })).toEqual({ bl: [2000] })
    expect(cmcdFromRequest("/s?CMCD=%FF", {})).toBeNull()
  })
})

describe("recordsOf", () => {
  it("drops a record that fails to parse and keeps the rest", () => {
    expect(recordsOf("e=ps,sta=p\ne=ps,sta=\r\ne=t,ts=1\r\n")).toEqual([{ e: "ps", sta: "p" }, { e: "t", ts: 1 }])
  })

  it("accepts application/cmcd and text/cmcd with parameters, nothing else", () => {
    expect(["application/cmcd", "Text/CMCD; charset=utf-8", "application/json", null].map(isEventContentType)).toEqual([true, true, false, false])
  })
})
