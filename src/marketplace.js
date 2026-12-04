"use strict";
const bcrypt = require("bcryptjs");
const crypto = require("crypto");

const ROLE_PERMISSIONS = {
  super_admin: ["*"],
  verification_admin: ["dashboard:read","users:read","verification:read","verification:review","vehicles:read","vehicles:review","marketplace:read","security:read"],
  support_admin: ["dashboard:read","users:read","complaints:read","complaints:review","marketplace:read","marketplace:review","security:read"],
  finance_admin: ["dashboard:read","users:read","finance:read","finance:review","referrals:read"],
  viewer: ["dashboard:read","users:read","verification:read","vehicles:read","complaints:read","marketplace:read","security:read"]
};
function hasPermission(role, permission) {
  const a = ROLE_PERMISSIONS[String(role || "super_admin")] || [];
  return a.includes("*") || a.includes(permission);
}
function permissionMiddleware(requireAdmin, permission) {
  return (req,res,next) => requireAdmin(req,res,() => {
    if (!hasPermission(req.admin && req.admin.role, permission))
      return res.status(403).json({error:"इस Admin account को इस कार्य की अनुमति नहीं है।"});
    next();
  });
}
function audit(pool, data) {
  return pool.query(
    "INSERT INTO audit_log(actor_user_id,actor_type,actor_admin,action,subject_type,subject_id,details) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [data.actorUserId || null, data.actorUserId ? "user" : "admin", data.actorAdmin || null,
     data.action, data.subjectType, String(data.subjectId), JSON.stringify(data.details || {})]
  );
}
function registerDutyEventMiddleware(app,pool) {
  app.use("/api/duties",(req,res,next) => {
    const p=String(req.path||"");
    const m=p.match(/^\/(\d+)(?:\/(accept|cancel|booked|complete))?$/);
    const create=req.method==="POST"&&(p==="/"||p==="");
    const update=req.method==="PUT"&&m&&!m[2];
    const action=req.method==="POST"&&m&&["accept","cancel","booked","complete"].includes(m[2]);
    if(!create&&!update&&!action)return next();
    const oldP=m?pool.query("SELECT id,user_id,status,pickup_city,drop_city,vehicle_type,trip_type,duty_date,duty_time,payout_paise,notes_private FROM duties WHERE id=$1",[m[1]]).then(x=>x.rows[0]||null).catch(()=>null):Promise.resolve(null);
    oldP.then(old=>{
      const send=res.json.bind(res);
      res.json=(body)=>{
        if(res.statusCode>=200&&res.statusCode<300&&!(body&&body.idempotentReplay)){
          const duty=body&&body.duty;
          const id=String((duty&&duty.id)|| (m&&m[1]) || "");
          if(/^\d+$/.test(id)){
            const event=create?"posted":update?"updated":m[2];
            const oldValues=old?{status:old.status,pickup_city:old.pickup_city,drop_city:old.drop_city,vehicle_type:old.vehicle_type,trip_type:old.trip_type,duty_date:old.duty_date,duty_time:old.duty_time,payout_paise:old.payout_paise,notes_private:old.notes_private}:{};
            pool.query("INSERT INTO duty_events(duty_id,actor_user_id,event_type,old_values,new_values) VALUES($1,$2,$3,$4,$5)",
              [id,req.auth&&req.auth.user_id||null,event,JSON.stringify(oldValues),JSON.stringify(duty||body||{})])
              .catch(e=>console.error("Duty event log failed:",e.message));
          }
        }
        return send(body);
      };
      next();
    }).catch(next);
  });
}
function requireUserAction(pool, action) {
  return async (req,res,next) => {
    try {
      const r=await pool.query(
        "SELECT restriction_type,reason,expires_at FROM user_account_restrictions WHERE user_id=$1 AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at>now()) AND (restriction_type='suspended' OR ($2='post' AND restriction_type='posting_restricted') OR ($2='accept' AND restriction_type='acceptance_restricted') OR ($2='vehicle' AND restriction_type='posting_restricted')) ORDER BY CASE restriction_type WHEN 'suspended' THEN 0 ELSE 1 END,created_at DESC LIMIT 1",
        [req.auth.user_id,action]
      );
      const restriction=r.rows[0];
      if (!restriction) return next();
      if (restriction.restriction_type==="suspended" ||
          (action==="post" && restriction.restriction_type==="posting_restricted") ||
          (action==="accept" && restriction.restriction_type==="acceptance_restricted") ||
          (action==="vehicle" && restriction.restriction_type==="posting_restricted")) {
        return res.status(403).json({
          error: restriction.reason || "Admin की समीक्षा के कारण यह सुविधा अस्थायी रूप से उपलब्ध नहीं है।",
          restriction: restriction.restriction_type,
          expiresAt: restriction.expires_at
        });
      }
      next();
    } catch (e) { next(e); }
  };
}
function registerMarketplaceRoutes(deps) {
  const app=deps.app,pool=deps.pool,requireAuth=deps.requireAuth,requireAdmin=deps.requireAdmin;
  const encryptDocument=deps.encryptDocument,decryptDocument=deps.decryptDocument;
  const sendPushToUserIds=deps.sendPushToUserIds|| (async()=>{});
  const ap=p=>permissionMiddleware(requireAdmin,p);
  const maxDoc=4*1024*1024;

  app.get("/api/vehicles/mine",requireAuth,async(req,res,next)=>{
    try {
      await pool.query("UPDATE user_vehicles SET rc_status='reverification_required',rc_reviewer_note=CASE WHEN rc_reviewer_note='' THEN 'RC की वैधता समाप्त हो गई है; नई RC जमा करें।' ELSE rc_reviewer_note END,updated_at=now() WHERE user_id=$1 AND rc_expiry_date < (now() AT TIME ZONE 'Asia/Kolkata')::date AND rc_status='approved'",[req.auth.user_id]);
      const r=await pool.query("SELECT id,vehicle_type,vehicle_model,registration_number,seats,rc_expiry_date,rc_status,rc_reviewer_note,created_at,updated_at,(rc_expiry_date IS NOT NULL AND rc_expiry_date<=(now() AT TIME ZONE 'Asia/Kolkata')::date+30) AS rc_expiry_warning,(rc_expiry_date IS NOT NULL AND rc_expiry_date<(now() AT TIME ZONE 'Asia/Kolkata')::date) AS rc_expired FROM user_vehicles WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",[req.auth.user_id]);
      res.set("Cache-Control","no-store");res.json({vehicles:r.rows});
    }catch(e){next(e);}
  });
  app.post("/api/vehicles",requireAuth,requireUserAction(pool,"vehicle"),async(req,res,next)=>{
    try {
      if(!["driver","both"].includes(req.auth.role_mode))return res.status(403).json({error:"वाहन जोड़ने के लिए Driver भूमिका जरूरी है।"});
      const type=String(req.body.vehicleType||"").trim().slice(0,80),model=String(req.body.vehicleModel||"").trim().slice(0,120);
      const reg=String(req.body.registrationNumber||"").toUpperCase().replace(/\s+/g," ").trim().slice(0,24);
      const seats=req.body.seats==null||req.body.seats===""?4:Number(req.body.seats);
      const expiry=req.body.rcExpiryDate?String(req.body.rcExpiryDate).slice(0,10):null;
      const f=req.body.rcDocument||{},mime=String(f.mimeType||""),filename=String(f.fileName||"vehicle-rc").slice(0,120),b64=String(f.dataBase64||"");
      if(!type||!reg)return res.status(400).json({error:"गाड़ी का प्रकार और रजिस्ट्रेशन नंबर जरूरी हैं।"});
      if(!Number.isInteger(seats)||seats<1||seats>50)return res.status(400).json({error:"सीटों की संख्या 1 से 50 के बीच होनी चाहिए।"});
      if(!["application/pdf","image/jpeg","image/png"].includes(mime))return res.status(400).json({error:"RC केवल PDF, JPG या PNG में जमा करें।"});
      const raw=Buffer.from(b64,"base64");
      if(!raw.length||raw.length>maxDoc||raw.toString("base64").replace(/=+$/,"")!==b64.replace(/=+$/,""))return res.status(400).json({error:"RC फाइल 4 MB से छोटी और सही होनी चाहिए।"});
      if(!expiry||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(expiry))return res.status(400).json({error:"RC की वैधता की तारीख भरना जरूरी है।"});
      const matches=await pool.query("SELECT id,user_id FROM user_vehicles WHERE upper(regexp_replace(registration_number,'\\s','','g'))=upper(regexp_replace($1,'\\s','','g')) ORDER BY id LIMIT 10",[reg]);
      const duplicate=matches.rows.some(x=>String(x.user_id)!==String(req.auth.user_id));
      const rcSha256 = crypto.createHash("sha256").update(raw).digest("hex");
      const sameRc = await pool.query(
        "SELECT id,user_id FROM user_vehicles WHERE rc_sha256=$1 AND user_id<>$2 LIMIT 10",
        [rcSha256,req.auth.user_id]
      );
      const encrypted=encryptDocument({type:"vehicle_rc",mime,filename,dataBase64:raw.toString("base64")});
      const rcStatus=expiry&&expiry<new Date().toISOString().slice(0,10)?"reverification_required":"pending";
      const r=await pool.query("INSERT INTO user_vehicles(user_id,vehicle_type,vehicle_model,registration_number,seats,rc_expiry_date,rc_encrypted_payload,rc_sha256,rc_status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id,vehicle_type,vehicle_model,registration_number,seats,rc_expiry_date,rc_status,created_at",
        [req.auth.user_id,type,model,reg,seats,expiry,encrypted,rcSha256,rcStatus]);
      if(sameRc.rowCount)await pool.query("INSERT INTO security_alerts(alert_type,subject_type,subject_id,details) VALUES('matching_rc_fingerprint','user_vehicle',$1,$2)",
        [String(r.rows[0].id),JSON.stringify({registrationNumber:reg,ownerUserId:req.auth.user_id,matchedVehicleIds:sameRc.rows.map(x=>x.id),severity:"review_required"})]);
      if(duplicate)await pool.query("INSERT INTO security_alerts(alert_type,subject_type,subject_id,details) VALUES('duplicate_vehicle_registration','user_vehicle',$1,$2)",
        [String(r.rows[0].id),JSON.stringify({registrationNumber:reg,ownerUserId:req.auth.user_id,matchedVehicleIds:matches.rows.filter(x=>String(x.user_id)!==String(req.auth.user_id)).map(x=>x.id),severity:"review_required"})]);
      await audit(pool,{actorUserId:req.auth.user_id,action:"vehicle_registered",subjectType:"user_vehicle",subjectId:r.rows[0].id,details:{registrationNumber:reg,rcStatus,duplicateAlert:duplicate}});
      res.status(201).json({vehicle:r.rows[0],duplicateAlert:duplicate,message:duplicate?"गाड़ी जमा हुई है। समान नंबर की Admin समीक्षा होगी; अभी कोई ऑटो-ब्लॉक नहीं हुआ।":"गाड़ी और RC सुरक्षित रूप से जमा हुए हैं। Admin की जाँच बाकी है।"});
    }catch(e){next(e);}
  });
  app.post("/api/vehicles/:id/reverify",requireAuth,requireUserAction(pool,"vehicle"),async(req,res,next)=>{
    try {
      const id=String(req.params.id||"");
      if(!/^\d+$/.test(id))return res.status(400).json({error:"Vehicle ID गलत है।"});
      const vehicle=await pool.query("SELECT id,user_id,registration_number FROM user_vehicles WHERE id=$1 AND user_id=$2",[id,req.auth.user_id]);
      if(!vehicle.rowCount)return res.status(404).json({error:"आपकी गाड़ी नहीं मिली।"});
      const expiry=String(req.body.rcExpiryDate||"").slice(0,10);
      if(!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(expiry))return res.status(400).json({error:"RC की नई वैधता तारीख भरना जरूरी है।"});
      const f=req.body.rcDocument||{},mime=String(f.mimeType||""),filename=String(f.fileName||"vehicle-rc").slice(0,120),b64=String(f.dataBase64||"");
      if(!["application/pdf","image/jpeg","image/png"].includes(mime))return res.status(400).json({error:"RC केवल PDF, JPG या PNG में जमा करें।"});
      const raw=Buffer.from(b64,"base64");
      if(!raw.length||raw.length>maxDoc||raw.toString("base64").replace(/=+$/,"")!==b64.replace(/=+$/,""))return res.status(400).json({error:"RC फाइल 4 MB से छोटी और सही होनी चाहिए।"});
      const sha=crypto.createHash("sha256").update(raw).digest("hex");
      const encrypted=encryptDocument({type:"vehicle_rc",mime,filename,dataBase64:raw.toString("base64")});
      const expiryStatus=await pool.query("SELECT CASE WHEN $1::date < (now() AT TIME ZONE 'Asia/Kolkata')::date THEN 'reverification_required' ELSE 'pending' END AS status",[expiry]);
      const status=expiryStatus.rows[0].status;
      const updated=await pool.query(
        "UPDATE user_vehicles SET rc_expiry_date=$1,rc_encrypted_payload=$2,rc_sha256=$3,rc_status=$4,rc_reviewer_note='',reviewed_by=NULL,reviewed_at=NULL,updated_at=now() WHERE id=$5 AND user_id=$6 RETURNING id,vehicle_type,vehicle_model,registration_number,seats,rc_expiry_date,rc_status,updated_at",
        [expiry,encrypted,sha,status,id,req.auth.user_id]
      );
      const matches=await pool.query("SELECT id,user_id FROM user_vehicles WHERE rc_sha256=$1 AND user_id<>$2 AND id<>$3 LIMIT 10",[sha,req.auth.user_id,id]);
      if(matches.rowCount)await pool.query("INSERT INTO security_alerts(alert_type,subject_type,subject_id,details) VALUES('matching_rc_fingerprint','user_vehicle',$1,$2)",[String(id),JSON.stringify({registrationNumber:vehicle.rows[0].registration_number,matchedVehicleIds:matches.rows.map(x=>x.id),severity:"review_required"})]);
      await audit(pool,{actorUserId:req.auth.user_id,action:"vehicle_rc_reverification_submitted",subjectType:"user_vehicle",subjectId:id,details:{registrationNumber:vehicle.rows[0].registration_number,rcExpiryDate:expiry,duplicateFingerprint:matches.rowCount>0}});
      void sendPushToUserIds([req.auth.user_id],"नई RC जाँच के लिए जमा हुई","आपकी गाड़ी की नई RC Admin Review के लिए जमा हो गई है।",{type:"vehicle_rc_status",vehicleId:id,status});
      res.json({ok:true,vehicle:updated.rows[0],message:"नई RC जमा हो गई है। Admin की जाँच बाकी है।"});
    }catch(e){next(e);}
  });

  app.get("/api/admin/vehicles",ap("vehicles:read"),async(req,res,next)=>{
    try {
      await pool.query("UPDATE user_vehicles SET rc_status='reverification_required',rc_reviewer_note=CASE WHEN rc_reviewer_note='' THEN 'RC की वैधता समाप्त हो गई है; नई RC जमा करें।' ELSE rc_reviewer_note END,updated_at=now() WHERE rc_expiry_date < (now() AT TIME ZONE 'Asia/Kolkata')::date AND rc_status='approved'");
      const status=["all","pending","approved","rejected","reverification_required"].includes(String(req.query.status||""))?String(req.query.status):"all";
      const r=await pool.query("SELECT v.id,v.user_id,v.vehicle_type,v.vehicle_model,v.registration_number,v.seats,v.rc_expiry_date,v.rc_status,v.rc_reviewer_note,v.created_at,v.reviewed_at,(v.rc_expiry_date IS NOT NULL AND v.rc_expiry_date<=(now() AT TIME ZONE 'Asia/Kolkata')::date+30) AS rc_expiry_warning,(v.rc_expiry_date IS NOT NULL AND v.rc_expiry_date<(now() AT TIME ZONE 'Asia/Kolkata')::date) AS rc_expired,u.name AS user_name,u.phone,u.role_mode,u.agency_name FROM user_vehicles v JOIN users u ON u.id=v.user_id WHERE ($1='all' OR v.rc_status=$1) ORDER BY CASE WHEN v.rc_status='pending' THEN 0 ELSE 1 END,v.created_at ASC LIMIT 500",[status]);
      res.json({vehicles:r.rows});
    }catch(e){next(e);}
  });
  app.get("/api/admin/vehicles/:id/rc",ap("vehicles:read"),async(req,res,next)=>{
    try {
      if(!/^\d+$/.test(String(req.params.id||"")))return res.status(400).json({error:"Vehicle ID गलत है।"});
      const r=await pool.query("SELECT rc_encrypted_payload FROM user_vehicles WHERE id=$1",[req.params.id]);
      if(!r.rowCount||!r.rows[0].rc_encrypted_payload)return res.status(404).json({error:"RC document नहीं मिला।"});
      const d=JSON.parse(decryptDocument(r.rows[0].rc_encrypted_payload).toString("utf8")),bytes=Buffer.from(d.dataBase64||"","base64");
      if(!bytes.length)return res.status(404).json({error:"RC file खाली है।"});
      const filename=String(d.filename||"vehicle-rc").replace(/[\r\n"\\]/g,"_");
      res.set("Content-Type",d.mime||"application/octet-stream");res.set("Content-Disposition",'inline; filename="'+filename+'"');res.set("Cache-Control","no-store");res.send(bytes);
    }catch(e){next(e);}
  });
  app.post("/api/admin/vehicles/:id/review",ap("vehicles:review"),async(req,res,next)=>{
    try {
      const id=String(req.params.id||""),status=String(req.body.status||"").toLowerCase(),note=String(req.body.note||"").trim().slice(0,500);
      if(!/^\d+$/.test(id)||!["approved","rejected"].includes(status))return res.status(400).json({error:"Vehicle ID या Status सही नहीं है।"});
      const v=await pool.query("SELECT id,user_id,rc_expiry_date,(rc_expiry_date IS NOT NULL AND rc_expiry_date < (now() AT TIME ZONE 'Asia/Kolkata')::date) AS rc_expired FROM user_vehicles WHERE id=$1",[id]);
      if(!v.rowCount)return res.status(404).json({error:"गाड़ी नहीं मिली।"});
      const next=status==="approved"&&v.rows[0].rc_expired===true?"reverification_required":status;
      const r=await pool.query("UPDATE user_vehicles SET rc_status=$1,rc_reviewer_note=$2,reviewed_by=$3,reviewed_at=now(),updated_at=now() WHERE id=$4 RETURNING id,user_id,rc_status,rc_reviewer_note,reviewed_at",
        [next,note,req.admin&&req.admin.username||"admin",id]);
      await audit(pool,{actorAdmin:req.admin&&req.admin.username||"admin",action:"vehicle_rc_review",subjectType:"user_vehicle",subjectId:id,details:{status:next,note}});
      void sendPushToUserIds([v.rows[0].user_id],"वाहन RC की स्थिति अपडेट हुई",next==="approved"?"आपकी गाड़ी की RC जाँच पूरी हुई।":next==="rejected"?"आपकी RC स्वीकार नहीं हुई। ऐप में कारण देखें।":"RC की वैधता समाप्त है; दोबारा जाँच जरूरी है।",{type:"vehicle_rc_status",vehicleId:id,status:next});
      res.json({ok:true,vehicle:r.rows[0]});
    }catch(e){next(e);}
  });

  app.get("/api/account/security-status",requireAuth,async(req,res,next)=>{
    try {
      const r=await pool.query("SELECT restriction_type,reason,expires_at,created_at FROM user_account_restrictions WHERE user_id=$1 AND lifted_at IS NULL AND (expires_at IS NULL OR expires_at>now()) ORDER BY CASE restriction_type WHEN 'suspended' THEN 0 WHEN 'posting_restricted' THEN 1 WHEN 'acceptance_restricted' THEN 2 ELSE 3 END,created_at DESC LIMIT 20",[req.auth.user_id]);
      res.json({restriction:r.rows[0]||null,restrictions:r.rows});
    }catch(e){next(e);}
  });

  app.post("/api/members/:id/report",requireAuth,async(req,res,next)=>{
    try {
      const target=String(req.params.id||""),reason=String(req.body.reason||"").trim(),details=String(req.body.details||"").trim().slice(0,1500);
      const dutyId=req.body.relatedDutyId&&/^\d+$/.test(String(req.body.relatedDutyId))?String(req.body.relatedDutyId):null;
      if(!/^\d+$/.test(target)||target===String(req.auth.user_id))return res.status(400).json({error:"सदस्य ID सही नहीं है।"});
      if(!["fake_identity","fake_number","payment_issue","misconduct","other"].includes(reason))return res.status(400).json({error:"शिकायत का कारण चुनें।"});
      const u=await pool.query("SELECT id,phone FROM users WHERE id=$1 AND account_deleted_at IS NULL",[target]);if(!u.rowCount)return res.status(404).json({error:"सदस्य नहीं मिला।"});
      if(dutyId){const d=await pool.query("SELECT user_id,accepted_by_user_id FROM duties WHERE id=$1",[dutyId]);if(!d.rowCount||![String(d.rows[0].user_id),String(d.rows[0].accepted_by_user_id||"")].includes(target))return res.status(400).json({error:"यह ड्यूटी इस सदस्य से संबंधित नहीं है।"});}
      const r=await pool.query("INSERT INTO member_reports(reporter_user_id,reported_user_id,related_duty_id,reason,details,status) VALUES($1,$2,$3,$4,$5,'awaiting_response') RETURNING id,status,created_at",[req.auth.user_id,target,dutyId,reason,details]);
      await pool.query("INSERT INTO member_report_events(report_id,actor_user_id,event_type,details) VALUES($1,$2,'report_submitted',$3)",[r.rows[0].id,req.auth.user_id,JSON.stringify({reason,relatedDutyId:dutyId})]);
      if(reason==="fake_number"||reason==="fake_identity")await pool.query("INSERT INTO security_alerts(alert_type,subject_type,subject_id,details) VALUES($1,'user',$2,$3)",
        [reason==="fake_number"?"reported_fake_number":"reported_fake_identity",target,JSON.stringify({reportId:r.rows[0].id,reporterUserId:req.auth.user_id})]);
      if(reason==="fake_number"){
        const digits=String(u.rows[0].phone||"").replace(/\\D/g,"");
        const local=digits.length===12&&digits.startsWith("91")?digits.slice(2):digits.length===10?digits:"";
        if(local){
          const count=await pool.query("SELECT COUNT(DISTINCT reporter_user_id)::int AS reporters FROM member_reports WHERE reported_user_id=$1 AND reason='fake_number' AND status IN ('awaiting_response','pending','under_review','actioned')",[target]);
          const reports=Number(count.rows[0].reporters||1),risk=reports>=3?"high":"watch";
          const reasonText=reports>=3?"तीन या अधिक अलग सदस्यों ने नंबर को संदिग्ध बताया; Admin सत्यापन जरूरी है।":"सदस्य ने नंबर को संदिग्ध बताया; Admin सत्यापन जरूरी है।";
          await pool.query("INSERT INTO suspicious_phone_numbers(phone_normalized,risk_level,reason,status,source,report_count,last_reported_at,created_by) VALUES($1,$2,$3,'active','member_report',$4,now(),'system') ON CONFLICT(phone_normalized) DO UPDATE SET risk_level=CASE WHEN suspicious_phone_numbers.risk_level='blocked' THEN 'blocked' ELSE EXCLUDED.risk_level END,reason=EXCLUDED.reason,status='active',source='member_report',report_count=EXCLUDED.report_count,last_reported_at=now(),updated_at=now()",["+91"+local,risk,reasonText,reports]);
        }
      }
      await audit(pool,{actorUserId:req.auth.user_id,action:"member_report_submitted",subjectType:"member_report",subjectId:r.rows[0].id,details:{target,reason,relatedDutyId:dutyId}});
      void sendPushToUserIds([target],"आपके अकाउंट के संबंध में शिकायत मिली","जवाब देने के लिए ऐप के शिकायत केंद्र में जाएँ।",{type:"member_report_response",reportId:r.rows[0].id});
      res.status(201).json({ok:true,report:r.rows[0],message:"शिकायत दर्ज हुई। संबंधित सदस्य को जवाब देने का अवसर दिया गया है।"});
    }catch(e){next(e);}
  });
  app.get("/api/member-reports",requireAuth,async(req,res,next)=>{
    try {
      const r=await pool.query("SELECT r.id,r.reporter_user_id,r.reported_user_id,r.related_duty_id,r.reason,r.details,r.status,r.member_response,r.admin_note,r.appeal_text,r.appeal_status,r.admin_action,r.created_at,r.updated_at,a.name AS reporter_name,b.name AS reported_name FROM member_reports r JOIN users a ON a.id=r.reporter_user_id JOIN users b ON b.id=r.reported_user_id WHERE r.reporter_user_id=$1 OR r.reported_user_id=$1 ORDER BY r.created_at DESC LIMIT 100",[req.auth.user_id]);
      res.json({reports:r.rows});
    }catch(e){next(e);}
  });
  app.post("/api/member-reports/:id/respond",requireAuth,async(req,res,next)=>{
    try {
      const response=String(req.body.response||"").trim().slice(0,1500);if(!response)return res.status(400).json({error:"अपना जवाब लिखें।"});
      const r=await pool.query("UPDATE member_reports SET member_response=$1,status='pending',responded_at=now(),updated_at=now() WHERE id=$2 AND reported_user_id=$3 AND status='awaiting_response' RETURNING id,status",[response,req.params.id,req.auth.user_id]);
      if(!r.rowCount)return res.status(404).json({error:"जवाब देने के लिए शिकायत नहीं मिली या वह आगे बढ़ चुकी है।"});
      await pool.query("INSERT INTO member_report_events(report_id,actor_user_id,event_type,details) VALUES($1,$2,'member_response',$3)",[req.params.id,req.auth.user_id,JSON.stringify({response})]);
      await audit(pool,{actorUserId:req.auth.user_id,action:"member_report_response",subjectType:"member_report",subjectId:req.params.id});
      res.json({ok:true,report:r.rows[0]});
    }catch(e){next(e);}
  });
  app.post("/api/member-reports/:id/appeal",requireAuth,async(req,res,next)=>{
    try {
      const appeal=String(req.body.appeal||"").trim().slice(0,1500);if(!appeal)return res.status(400).json({error:"अपील का कारण लिखें।"});
      const r=await pool.query("UPDATE member_reports SET appeal_text=$1,appeal_status='pending',status='appeal_pending',updated_at=now() WHERE id=$2 AND reported_user_id=$3 AND status IN ('actioned','dismissed') RETURNING id,status,appeal_status",[appeal,req.params.id,req.auth.user_id]);
      if(!r.rowCount)return res.status(404).json({error:"इस शिकायत पर अपील उपलब्ध नहीं है।"});
      await pool.query("INSERT INTO member_report_events(report_id,actor_user_id,event_type,details) VALUES($1,$2,'appeal_submitted',$3)",[req.params.id,req.auth.user_id,JSON.stringify({appeal})]);
      await audit(pool,{actorUserId:req.auth.user_id,action:"member_report_appeal",subjectType:"member_report",subjectId:req.params.id});
      res.json({ok:true,report:r.rows[0]});
    }catch(e){next(e);}
  });
  app.get("/api/admin/member-reports",ap("complaints:read"),async(req,res,next)=>{
    try {
      const status=String(req.query.status||"all"),allowed=["all","awaiting_response","pending","under_review","actioned","dismissed","appeal_pending"],filter=allowed.includes(status)?status:"all";
      const r=await pool.query("SELECT r.*,a.name AS reporter_name,a.phone AS reporter_phone,b.name AS reported_name,b.phone AS reported_phone FROM member_reports r JOIN users a ON a.id=r.reporter_user_id JOIN users b ON b.id=r.reported_user_id WHERE ($1='all' OR r.status=$1) ORDER BY r.created_at DESC LIMIT 500",[filter]);
      res.json({reports:r.rows});
    }catch(e){next(e);}
  });
  app.post("/api/admin/member-reports/:id/decision",ap("complaints:review"),async(req,res,next)=>{
    try {
      const id=String(req.params.id||""),action=String(req.body.action||""),note=String(req.body.note||"").trim().slice(0,1000),hours=Math.max(0,Math.min(720,Number(req.body.durationHours||0)));
      if(!/^\d+$/.test(id)||!["dismiss","warning","restrict_posting","restrict_acceptance","suspend","restore"].includes(action))return res.status(400).json({error:"कार्रवाई सही नहीं है।"});
      const rr=await pool.query("SELECT id,reported_user_id,status FROM member_reports WHERE id=$1",[id]);if(!rr.rowCount)return res.status(404).json({error:"शिकायत नहीं मिली।"});
      if (rr.rows[0].status==="awaiting_response" && action!=="dismiss") return res.status(409).json({error:"पहले संबंधित सदस्य को जवाब देने का अवसर दें।"});
      const userId=rr.rows[0].reported_user_id;let restriction=null;
      if(action==="warning")restriction="warning";if(action==="restrict_posting")restriction="posting_restricted";if(action==="restrict_acceptance")restriction="acceptance_restricted";if(action==="suspend")restriction="suspended";
      const c=await pool.connect();
      try {
        await c.query("BEGIN");
        if(restriction){
          await c.query("UPDATE user_account_restrictions SET lifted_at=now(),lifted_by=$2 WHERE user_id=$1 AND report_id=$3 AND lifted_at IS NULL",[userId,req.admin&&req.admin.username||"admin",id]);
          await c.query("INSERT INTO user_account_restrictions(user_id,report_id,restriction_type,reason,expires_at,created_by) VALUES($1,$2,$3,$4,$5,$6)",
            [userId,id,restriction,note||action,hours?new Date(Date.now()+hours*3600000).toISOString():null,req.admin&&req.admin.username||"admin"]);
        } else if(action==="warning") {
          await c.query("INSERT INTO user_account_restrictions(user_id,report_id,restriction_type,reason,created_by) VALUES($1,$2,'warning',$3,$4)",
            [userId,id,note||"Admin warning",req.admin&&req.admin.username||"admin"]);
        } else if(action==="dismiss"||action==="restore") {
          await c.query("UPDATE user_account_restrictions SET lifted_at=now(),lifted_by=$2 WHERE user_id=$1 AND report_id=$3 AND lifted_at IS NULL",[userId,req.admin&&req.admin.username||"admin",id]);
        }
        const status=action==="dismiss"?"dismissed":"actioned";
        await c.query("UPDATE member_reports SET status=$1,admin_action=$2,admin_note=$3,reviewed_by=$4,reviewed_at=now(),appeal_status=CASE WHEN $2='restore' THEN 'accepted' ELSE appeal_status END,updated_at=now() WHERE id=$5",
          [status,action,note,req.admin&&req.admin.username||"admin",id]);
        await c.query("INSERT INTO member_report_events(report_id,actor_admin,event_type,details) VALUES($1,$2,'admin_decision',$3)",[id,req.admin&&req.admin.username||"admin",JSON.stringify({action,note,durationHours:hours})]);
        await c.query("INSERT INTO audit_log(actor_type,actor_admin,action,subject_type,subject_id,details) VALUES('admin',$1,'member_report_decision','member_report',$2,$3)",
          [req.admin&&req.admin.username||"admin",id,JSON.stringify({action,note,targetUserId:userId,durationHours:hours})]);
        await c.query("COMMIT");
      }catch(e){await c.query("ROLLBACK").catch(()=>{});throw e;}finally{c.release();}
      void sendPushToUserIds([userId],"Gudiya अकाउंट समीक्षा अपडेट",action==="dismiss"||action==="restore"?"आपके अकाउंट पर लगी समीक्षा/पाबंदी हटाई गई है।":"आपके अकाउंट पर Admin ने कार्रवाई की है। विवरण और अपील विकल्प ऐप में देखें।",{type:"account_review",action});
      res.json({ok:true,action,userId});
    }catch(e){next(e);}
  });

  app.get("/api/admin/duty-duplicates",ap("marketplace:read"),async(_req,res,next)=>{
    try {
      const r=await pool.query("SELECT a.id,a.user_id,a.matched_duty_id,a.alert_type,a.similarity_score,a.candidate_data,a.status,a.created_at,u.name AS poster_name,u.phone AS poster_phone,d.pickup_city AS matched_pickup,d.drop_city AS matched_drop FROM duplicate_duty_alerts a JOIN users u ON u.id=a.user_id LEFT JOIN duties d ON d.id=a.matched_duty_id ORDER BY a.created_at DESC LIMIT 500");
      res.json({alerts:r.rows});
    }catch(e){next(e);}
  });
  app.post("/api/admin/duty-duplicates/:id/review",ap("marketplace:review"),async(req,res,next)=>{
    try {
      const status=String(req.body.status||"");if(!["reviewed","dismissed","allowed"].includes(status))return res.status(400).json({error:"Review status गलत है।"});
      const r=await pool.query("UPDATE duplicate_duty_alerts SET status=$1,reviewed_by=$2,review_note=$3,reviewed_at=now() WHERE id=$4 RETURNING id,status",[status,req.admin&&req.admin.username||"admin",String(req.body.note||"").slice(0,800),req.params.id]);
      if(!r.rowCount)return res.status(404).json({error:"Duplicate alert नहीं मिला।"});
      await audit(pool,{actorAdmin:req.admin&&req.admin.username||"admin",action:"duplicate_duty_review",subjectType:"duplicate_duty_alert",subjectId:req.params.id,details:{status,note:req.body.note||""}});
      res.json({ok:true,alert:r.rows[0]});
    }catch(e){next(e);}
  });

  app.get("/api/duties/:id/history",requireAuth,async(req,res,next)=>{
    try {
      const id=String(req.params.id||"");const d=await pool.query("SELECT id,user_id,accepted_by_user_id FROM duties WHERE id=$1",[id]);
      if(!d.rowCount)return res.status(404).json({error:"ड्यूटी नहीं मिली।"});
      if(![String(d.rows[0].user_id),String(d.rows[0].accepted_by_user_id||"")].includes(String(req.auth.user_id)))return res.status(403).json({error:"यह ड्यूटी इतिहास देखने की अनुमति नहीं है।"});
      const r=await pool.query("SELECT id,event_type,actor_user_id,old_values,new_values,created_at FROM duty_events WHERE duty_id=$1 ORDER BY created_at,id LIMIT 300",[id]);
      res.set("Cache-Control","no-store");res.json({dutyId:id,history:r.rows});
    }catch(e){next(e);}
  });
  app.get("/api/admin/duties/:id/history",ap("marketplace:read"),async(req,res,next)=>{
    try {
      const r=await pool.query("SELECT id,event_type,actor_user_id,actor_admin,old_values,new_values,created_at FROM duty_events WHERE duty_id=$1 ORDER BY created_at,id LIMIT 500",[req.params.id]);
      res.json({history:r.rows});
    }catch(e){next(e);}
  });
  app.get("/api/admin/available-vehicles",ap("vehicles:read"),async(req,res,next)=>{
    try {
      const status=["all","available","unavailable"].includes(String(req.query.status||""))?String(req.query.status):"all",city=String(req.query.city||"").trim().slice(0,120);
      const r=await pool.query("SELECT v.*,u.name AS owner_name,u.phone AS owner_phone FROM available_vehicles v JOIN users u ON u.id=v.user_id WHERE ($1='all' OR v.status=$1) AND ($2='' OR v.city ILIKE '%'||$2||'%') ORDER BY v.available_from DESC LIMIT 500",[status,city]);
      res.json({vehicles:r.rows});
    }catch(e){next(e);}
  });
  app.post("/api/privacy/requests",requireAuth,async(req,res,next)=>{
    try {
      const type=String(req.body.requestType||""),details=String(req.body.details||"").trim().slice(0,1000);
      if(!["access","export","delete"].includes(type))return res.status(400).json({error:"Privacy request का प्रकार सही नहीं है।"});
      const r=await pool.query("INSERT INTO privacy_requests(user_id,request_type,details) VALUES($1,$2,$3) RETURNING id,status,created_at",[req.auth.user_id,type,details]);
      await audit(pool,{actorUserId:req.auth.user_id,action:"privacy_request_submitted",subjectType:"privacy_request",subjectId:r.rows[0].id,details:{requestType:type}});
      res.status(201).json({ok:true,request:r.rows[0],message:"आपका अनुरोध Admin को भेज दिया गया है।"});
    }catch(e){next(e);}
  });
  app.get("/api/admin/privacy/requests",ap("security:read"),async(_req,res,next)=>{
    try {const r=await pool.query("SELECT p.*,u.name,u.phone,u.account_deleted_at FROM privacy_requests p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC LIMIT 300");res.json({requests:r.rows});}
    catch(e){next(e);}
  });
  app.post("/api/admin/privacy/requests/:id/review",ap("security:manage"),async(req,res,next)=>{
    try {
      const id=String(req.params.id||""),status=String(req.body.status||"");
      if(!/^\d+$/.test(id))return res.status(400).json({error:"Privacy request ID गलत है।"});
      if(!["reviewing","completed","rejected"].includes(status))return res.status(400).json({error:"Privacy request status गलत है।"});
      const request=await pool.query("SELECT id,user_id,request_type FROM privacy_requests WHERE id=$1",[id]);
      if(!request.rowCount)return res.status(404).json({error:"Privacy request नहीं मिली।"});
      if(status==="completed"&&request.rows[0].request_type==="delete"){
        const account=await pool.query("SELECT account_deleted_at FROM users WHERE id=$1",[request.rows[0].user_id]);
        if(!account.rowCount||!account.rows[0].account_deleted_at){
          return res.status(409).json({error:"Delete Request को Completed करने से पहले Admin Users से अकाउंट Anonymize करें। इससे व्यक्तिगत पहचान/दस्तावेज हटेंगे और जरूरी Duty, Payment व Audit History सुरक्षित रहेगी।"});
        }
      }
      const r=await pool.query("UPDATE privacy_requests SET status=$1,admin_note=$2,reviewed_by=$3,reviewed_at=now() WHERE id=$4 RETURNING id,status,request_type",[status,String(req.body.note||"").slice(0,1000),req.admin&&req.admin.username||"admin",id]);
      if(!r.rowCount)return res.status(404).json({error:"Privacy request नहीं मिली।"});
      await audit(pool,{actorAdmin:req.admin&&req.admin.username||"admin",action:"privacy_request_review",subjectType:"privacy_request",subjectId:id,details:{status,note:req.body.note||"",requestType:request.rows[0].request_type}});
      res.json({ok:true,request:r.rows[0]});
    }catch(e){next(e);}
  });

  app.get("/api/admin/security-alerts",ap("security:read"),async(req,res,next)=>{
    try {
      const status=["all","pending","reviewed","dismissed","actioned"].includes(String(req.query.status||""))?String(req.query.status):"pending";
      const r=await pool.query("SELECT id,alert_type,subject_type,subject_id,details,status,created_at,reviewed_by,reviewed_at FROM security_alerts WHERE ($1='all' OR status=$1) ORDER BY created_at DESC LIMIT 500",[status]);
      res.json({alerts:r.rows});
    }catch(e){next(e);}
  });
  app.post("/api/admin/security-alerts/:id/review",ap("security:manage"),async(req,res,next)=>{
    try {
      const status=String(req.body.status||"");
      if(!["reviewed","dismissed","actioned"].includes(status))return res.status(400).json({error:"Alert status गलत है।"});
      const r=await pool.query("UPDATE security_alerts SET status=$1,reviewed_by=$2,reviewed_at=now() WHERE id=$3 RETURNING id,status",[status,req.admin&&req.admin.username||"admin",req.params.id]);
      if(!r.rowCount)return res.status(404).json({error:"Security alert नहीं मिला।"});
      await audit(pool,{actorAdmin:req.admin&&req.admin.username||"admin",action:"security_alert_review",subjectType:"security_alert",subjectId:req.params.id,details:{status,note:req.body.note||""}});
      res.json({ok:true,alert:r.rows[0]});
    }catch(e){next(e);}
  });

  // Member reliability: only actual participants of a booked duty can rate one another.
  app.post("/api/duties/:id/rate",requireAuth,async(req,res,next)=>{
    try {
      const id=String(req.params.id||""),stars=Number(req.body.stars),comment=String(req.body.comment||"").trim().slice(0,500);
      if(!/^\d+$/.test(id)||!Number.isInteger(stars)||stars<1||stars>5)return res.status(400).json({error:"ड्यूटी और 1 से 5 स्टार की रेटिंग चुनें।"});
      const d=await pool.query("SELECT id,user_id,accepted_by_user_id,status FROM duties WHERE id=$1",[id]);
      if(!d.rowCount)return res.status(404).json({error:"ड्यूटी नहीं मिली।"});
      const duty=d.rows[0],owner=String(duty.user_id),driver=String(duty.accepted_by_user_id||""),actor=String(req.auth.user_id);
      if(String(duty.status).toLowerCase()!=="booked"||!driver)return res.status(409).json({error:"रेटिंग केवल Booked ड्यूटी पूरी होने के बाद दी जा सकती है।"});
      const target=actor===owner?driver:actor===driver?owner:null;
      if(!target)return res.status(403).json({error:"इस ड्यूटी के प्रतिभागी ही रेटिंग दे सकते हैं।"});
      const result=await pool.query("INSERT INTO member_ratings(duty_id,rater_user_id,rated_user_id,stars,comment) VALUES($1,$2,$3,$4,$5) ON CONFLICT(duty_id,rater_user_id) DO NOTHING RETURNING id,duty_id,rated_user_id,stars,comment,created_at",[id,actor,target,stars,comment]);
      if(!result.rowCount)return res.status(409).json({error:"आप इस ड्यूटी के लिए पहले ही रेटिंग दे चुके हैं।"});
      await audit(pool,{actorUserId:req.auth.user_id,action:"member_rating_submitted",subjectType:"member",subjectId:target,details:{dutyId:id,stars}});
      const summary=await pool.query("SELECT ROUND(AVG(stars)::numeric,1) AS average,COUNT(*)::int AS count FROM member_ratings WHERE rated_user_id=$1",[target]);
      res.status(201).json({ok:true,rating:result.rows[0],reputation:summary.rows[0]});
    }catch(e){next(e);}
  });

  app.get("/api/members/:id/reputation",requireAuth,async(req,res,next)=>{
    try {
      const id=String(req.params.id||"");if(!/^\d+$/.test(id))return res.status(400).json({error:"Member ID सही नहीं है।"});
      const exists=await pool.query("SELECT id FROM users WHERE id=$1 AND account_deleted_at IS NULL",[id]);
      if(!exists.rowCount)return res.status(404).json({error:"सदस्य नहीं मिला।"});
      const r=await pool.query("SELECT ROUND(AVG(stars)::numeric,1) AS average,COUNT(*)::int AS count,COUNT(*) FILTER(WHERE stars=5)::int AS five_star,COUNT(*) FILTER(WHERE stars=4)::int AS four_star,COUNT(*) FILTER(WHERE stars=3)::int AS three_star,COUNT(*) FILTER(WHERE stars=2)::int AS two_star,COUNT(*) FILTER(WHERE stars=1)::int AS one_star FROM member_ratings WHERE rated_user_id=$1",[id]);
      const x=r.rows[0],average=Number(x.average||0),count=Number(x.count||0);
      const label=count<3?"नई प्रोफाइल":average>=4.5?"बेहतरीन भरोसेमंद":average>=4?"अच्छी विश्वसनीयता":average>=3?"सामान्य रेटिंग":"कम रेटिंग — ड्यूटी विवरण जाँचें";
      res.set("Cache-Control","no-store");res.json({memberId:id,average,count,distribution:{5:x.five_star,4:x.four_star,3:x.three_star,2:x.two_star,1:x.one_star},label});
    }catch(e){next(e);}
  });

  // Suspicious-number registry is an Admin review aid, not an automatic ban.
  app.get("/api/admin/suspicious-numbers",ap("security:read"),async(req,res,next)=>{
    try {
      const status=["all","active","reviewed","cleared"].includes(String(req.query.status||""))?String(req.query.status):"active";
      const r=await pool.query("SELECT id,phone_normalized,risk_level,reason,status,source,report_count,last_reported_at,created_by,created_at,updated_at,reviewed_by,reviewed_at FROM suspicious_phone_numbers WHERE ($1='all' OR status=$1) ORDER BY CASE risk_level WHEN 'blocked' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,updated_at DESC LIMIT 500",[status]);
      res.set("Cache-Control","no-store");res.json({numbers:r.rows});
    }catch(e){next(e);}
  });
  app.post("/api/admin/suspicious-numbers",ap("security:manage"),async(req,res,next)=>{
    try {
      const digits=String(req.body.phone||"").replace(/\D/g,"");
      const local=digits.length===12&&digits.startsWith("91")?digits.slice(2):digits.length===10?digits:"";
      const phone=local?"+91"+local:"",risk=String(req.body.riskLevel||"watch"),reason=String(req.body.reason||"").trim().slice(0,500);
      if(!/^\+91[6-9]\d{9}$/.test(phone)||!["watch","high","blocked"].includes(risk)||!reason)return res.status(400).json({error:"सही भारतीय मोबाइल नंबर, Risk Level और कारण भरें।"});
      const r=await pool.query("INSERT INTO suspicious_phone_numbers(phone_normalized,risk_level,reason,status,source,created_by) VALUES($1,$2,$3,'active','admin',$4) ON CONFLICT(phone_normalized) DO UPDATE SET risk_level=EXCLUDED.risk_level,reason=EXCLUDED.reason,status='active',updated_at=now(),reviewed_by=NULL,reviewed_at=NULL RETURNING id,phone_normalized,risk_level,reason,status,source,created_at,updated_at",[phone,risk,reason,req.admin&&req.admin.username||"admin"]);
      await audit(pool,{actorAdmin:req.admin&&req.admin.username||"admin",action:"suspicious_phone_flagged",subjectType:"phone_number",subjectId:r.rows[0].id,details:{riskLevel:risk,source:"admin"}});
      res.status(201).json({ok:true,number:r.rows[0],message:"नंबर को Admin समीक्षा सूची में जोड़ा गया। इससे अपने-आप किसी सदस्य का अकाउंट बंद नहीं होगा।"});
    }catch(e){next(e);}
  });
  app.patch("/api/admin/suspicious-numbers/:id",ap("security:manage"),async(req,res,next)=>{
    try {
      const id=String(req.params.id||""),status=String(req.body.status||""),risk=req.body.riskLevel==null?null:String(req.body.riskLevel),reason=req.body.reason==null?null:String(req.body.reason).trim().slice(0,500);
      if(!/^\d+$/.test(id)||!["active","reviewed","cleared"].includes(status)||(risk!==null&&!["watch","high","blocked"].includes(risk)))return res.status(400).json({error:"नंबर की समीक्षा स्थिति सही नहीं है।"});
      const r=await pool.query("UPDATE suspicious_phone_numbers SET status=$1,risk_level=COALESCE($2,risk_level),reason=COALESCE($3,reason),updated_at=now(),reviewed_by=$4,reviewed_at=now() WHERE id=$5 RETURNING id,phone_normalized,risk_level,reason,status,source,updated_at,reviewed_by,reviewed_at",[status,risk,reason,req.admin&&req.admin.username||"admin",id]);
      if(!r.rowCount)return res.status(404).json({error:"नंबर रिकॉर्ड नहीं मिला।"});
      await audit(pool,{actorAdmin:req.admin&&req.admin.username||"admin",action:"suspicious_phone_reviewed",subjectType:"phone_number",subjectId:id,details:{status,riskLevel:risk}});
      res.json({ok:true,number:r.rows[0]});
    }catch(e){next(e);}
  });

  app.get("/api/membership/payments/history",requireAuth,async(req,res,next)=>{
    try {
      const r=await pool.query("SELECT id,plan_months,amount_rupees,utr,status,created_at,admin_note FROM membership_payment_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",[req.auth.user_id]);
      res.json({payments:r.rows});
    }catch(e){next(e);}
  });

  app.get("/api/admin/permissions",requireAdmin,(req,res)=>{
    const role=req.admin&&req.admin.role||"super_admin";res.json({role,permissions:ROLE_PERMISSIONS[role]||[],roles:Object.keys(ROLE_PERMISSIONS)});
  });
  app.get("/api/admin/accounts",ap("security:manage"),async(_req,res,next)=>{
    try {const r=await pool.query("SELECT id,username,role,is_active,created_by,created_at,updated_at FROM admin_accounts ORDER BY created_at");res.json({accounts:r.rows,roles:Object.keys(ROLE_PERMISSIONS)});}
    catch(e){next(e);}
  });
  app.post("/api/admin/accounts",ap("security:manage"),async(req,res,next)=>{
    try {
      const username=String(req.body.username||"").trim(),password=String(req.body.password||""),role=String(req.body.role||"");
      if(!/^[A-Za-z0-9._-]{3,50}$/.test(username)||password.length<12||!Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS,role)||role==="super_admin")return res.status(400).json({error:"Username, कम-से-कम 12 अक्षर का password और वैध non-super-admin role दें।"});
      const hash=await bcrypt.hash(password,12);
      const r=await pool.query("INSERT INTO admin_accounts(username,password_hash,role,created_by) VALUES($1,$2,$3,$4) RETURNING id,username,role,is_active,created_at",[username,hash,role,req.admin&&req.admin.username||"admin"]);
      await audit(pool,{actorAdmin:req.admin&&req.admin.username||"admin",action:"admin_account_created",subjectType:"admin_account",subjectId:r.rows[0].id,details:{username,role}});
      res.status(201).json({account:r.rows[0]});
    }catch(e){if(e.code==="23505")return res.status(409).json({error:"यह Admin username पहले से मौजूद है।"});next(e);}
  });
  app.patch("/api/admin/accounts/:id",ap("security:manage"),async(req,res,next)=>{
    try {
      const role=req.body.role==null?null:String(req.body.role),active=req.body.isActive==null?null:req.body.isActive===true;
      if(role!==null&&(!Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS,role)||role==="super_admin"))return res.status(400).json({error:"Role सही नहीं है।"});
      const r=await pool.query("UPDATE admin_accounts SET role=COALESCE($1,role),is_active=COALESCE($2,is_active),updated_at=now() WHERE id=$3 RETURNING id,username,role,is_active,updated_at",[role,active,req.params.id]);
      if(!r.rowCount)return res.status(404).json({error:"Admin account नहीं मिला।"});
      await audit(pool,{actorAdmin:req.admin&&req.admin.username||"admin",action:"admin_account_updated",subjectType:"admin_account",subjectId:req.params.id,details:{role,isActive:active}});
      res.json({account:r.rows[0]});
    }catch(e){next(e);}
  });
}
module.exports={registerMarketplaceRoutes,registerDutyEventMiddleware,requireUserAction,permissionMiddleware,ROLE_PERMISSIONS,hasPermission};
