import Enemy from "../enemy/Enemy";
import type Handler from "./Handler";

//「星星不愿入睡」（act56side）：悠闲/忙碌的萨卡兹巫师召唤机制
//
// SummonBegin只释放一次：实机SP每秒+1（spData.increment=1、maxSp=spCost），
// 首放时刻就是spCost秒——不走技能系统（addSkill/spCost那套），直接用倒计时到点开技能：
//   悠闲 enemy_10251_dctpmg   spCost=20 → 20s后开始
//   忙碌 enemy_10251_dctpmg_2 spCost=5  → 5s后开始
// 技能流程：Skill_Begin → 持续Skill_Loop（期间不能移动）→ Skill_End收尾恢复常态动画；
// 期间每interval秒召唤cnt只、持续summon_duration秒：
// 首召延迟=黑板first_trigger_interval（部分技能带），没有就是interval；
// 之后每interval一次，总数=窗口内排得下的次数（例：75s/10s → 第10s起每10s一只，共7只）
// 召唤物从技能黑板enemy_key读取（数据驱动，不写死）
// SummonEnd技能条目不单独处理（窗口结束的Skill_End由上面的收尾倒计时播）
class act56side implements Handler{

  //全图广播，只认这两个巫师key；其余数值（spCost/interval/cnt/时长/召唤物）全来自技能数据
  private isWizard(key: string): boolean{
    return key === "enemy_10251_dctpmg" || key === "enemy_10251_dctpmg_2";
  }

  handleSkill(enemy: Enemy, skill: any){
    if(!this.isWizard(enemy.key)) return;
    //prefabKey在SkillHelper.parseSkill里被统一toLowerCase（"SummonBegin"→"summonbegin"）
    if(skill.prefabKey !== "summonbegin" || !skill.blackboard) return;

    const { interval, cnt, summon_duration, enemy_key, first_trigger_interval } = skill.blackboard;
    const firstDelay: number = skill.spCost;   //首放=spCost秒（SP每秒+1从0充能）
    //首召延迟：黑板带first_trigger_interval用它（数据里与duration/interval成组出现的
    //通用属性，如Fire{duration,interval,first}），没有就与循环同为interval
    const firstTick: number = first_trigger_interval ?? interval;

    //只放一次；addCountdown不去重，先remove再加（两pass安全）
    enemy.countdown.removeCountdown("summonBegin");
    enemy.countdown.addCountdown({
      name: "summonBegin",
      initCountdown: firstDelay,
      callback: () => {
        if(enemy.isFinished || enemy.isDisappear) return;
        this.startSummonSkill(enemy, interval, cnt, summon_duration, enemy_key, firstTick);
      },
    });
  }

  //技能窗口：锁移动 + Begin/Loop/End动画 + 周期召唤 + 到点收尾
  private startSummonSkill(enemy: Enemy, interval: number, cnt: number, duration: number, enemyKey: string, firstTick: number){
    //收尾要恢复技能前的常态动画，开播前先存下来
    const restIdle = enemy.idleAnimate;
    const restMove = enemy.moveAnimate;

    //整个窗口锁移动：Skill_Begin前先置位（canMove()里挡），Skill_End播完解锁；
    //unMoveable随get/set序列化跨pass，晕眩基线也会原样带回true，互不打架
    enemy.unMoveable = true;
    enemy.animationStateTransition({
      transAnimation: "Skill_Begin",
      idleAnimate: "Skill_Loop",   //窗口内idle/move都停在Loop姿态
      moveAnimate: "Skill_Loop",
      isWaitTrans: true,
    });

    //每interval秒召唤cnt只：首召在+firstTick秒（first_trigger_interval ?? interval），
    //之后每interval一次，总数=窗口[0,duration]内排得下的次数；
    //（countdown语义：initCountdown首次、countdown间隔、达maxCount后当次触发完移除；
    // maxCount=0会被当成"不限次数"，首召超出窗口时必须整个不挂）
    const tickCount = Math.floor((duration - firstTick) / interval) + 1;
    if(tickCount > 0){
      enemy.countdown.removeCountdown("summonTick");
      enemy.countdown.addCountdown({
        name: "summonTick",
        initCountdown: firstTick,
        countdown: interval,
        maxCount: tickCount,
        callback: () => {
          if(enemy.isFinished || enemy.isDisappear) return;
          for(let i = 0; i < cnt; i++){
            enemy.spawnExtraEnemy(enemyKey);   //出生在巫师脚下、共用其路径与当前检查点
          }
        },
      });
    }

    //duration秒后播Skill_End，动画播完解锁移动、恢复常态动画
    enemy.countdown.removeCountdown("summonEnd");
    enemy.countdown.addCountdown({
      name: "summonEnd",
      initCountdown: duration,
      callback: () => {
        if(enemy.isFinished || enemy.isDisappear) return;
        enemy.countdown.removeCountdown("summonTick");
        enemy.animationStateTransition({
          transAnimation: "Skill_End",
          idleAnimate: restIdle,
          moveAnimate: restMove,
          isWaitTrans: true,
          callback: () => {
            enemy.unMoveable = false;
          },
        });
      },
    });
  }
}
export default act56side;
