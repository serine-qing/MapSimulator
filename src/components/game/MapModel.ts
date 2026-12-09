import {getValue, RowColToVec2} from "@/components/utilities/utilities"
import RunesHelper from "./RunesHelper";
import TileManager from "./TileManager"
import {getEnemiesData} from "@/api/stages"
import AliasHelper from "./AliasHelper";
import * as spine from "@/spine";
import { getAnimation, sharedSkelEnemies } from "@/components/utilities/SpineHelper"
import GameConfig from "../utilities/GameConfig";
//资源一开始就加载完毕，所以放到这里处理
import assetsManager from "@/components/assetManager/assetsManager"
import * as THREE from "three"

import { getTrapsKey, getMeshsKey, getTokenCards } from "@/api/assets";
import { GC_Add } from "./GC";
import { parseSkill, parseTalent } from "./SkillHelper";
import SPFA from "./SPFA";
import { immuneTable } from "@/type";
import type {
  ActionData,
  trapData,
  EnemyData,
  EnemyRoute,
  CheckPoint,
  EnemyRef
} from "@/type";
import type {
  LevelDataJson,
  WaveJson,
  WaveFragmentJson,
  WaveActionJson,
  RouteJson,
  CheckPointJson,
  BranchPhaseJson,
  RuneJson,
  OverwrittenDataJson
} from "@/type/LevelJson";
import Global from "../utilities/Global";
import { ExtraWaveData } from "@/type/Map";

interface WaveData{
  advancedWaveTag?: string,
  actionDatas: ActionData[]
}

interface Description{
  text: string,
  color?: string,
  lineBreak?: boolean,     //是否换行
}

interface TokenCardData {
  initialCnt: number;
  hidden: boolean;
  alias: string | null;
  characterKey: string;
  level: number;
  mainSkillLvl: number;
  cost: number;
  respawntime: number;
  url?: string;
  texture?: THREE.Texture;
  trapData?: trapData;
}

interface HiddenGroup {
  key: string;
  group: unknown | null;
  runes: Record<string, unknown>[];
  desc: string;
  enemies?: EnemyData[];
}

//对地图json进行数据处理
//保证这个类里面都是不会更改的纯数据，因为整个生命周期里面只会调用一次
class MapModel{
  public sourceData: LevelDataJson;
  private extraRunes: { runesData?: string[]; matrixRunes?: RuneJson[] };

  public runesHelper: RunesHelper;

  public characterLimit: number;       //部署位
  public squadNum: number;             //携带位

  public tileManager: TileManager; //地图tiles
  public tokenCards: TokenCardData[] = [];
  public trapDatas: trapData[] = [];
  //按key预加载的装置资源"裸模板"（无位置/别名）：handler声明extraTrapKeys后，
  //地图没预置实例的key也会加载资源存到这里，动态部署时 getTrapProto(key) 当proto克隆
  public trapAssetTemplates: {[key: string]: trapData} = {};
  public bossRushAreaData: { start: number; end: number }[] = [];

  public waveDatas: WaveData[] = [];
  public extraWaves: ExtraWaveData[] = [];

  public enemyDatas: EnemyData[] = [];

  public routes: EnemyRoute[] = [];
  public extraRoutes: EnemyRoute[] = [];

  public SPFA: SPFA;  //寻路对象

  public hiddenGroups: HiddenGroup[];

  public extraDescription: Description[] = [];  //额外地图描述
  constructor(data: LevelDataJson, extraRunes: { runesData?: string[]; matrixRunes?: RuneJson[] }){
    this.sourceData = data;
    this.extraRunes = extraRunes;
  }

  //异步数据，需要在实例化的时候手动调用
  public async init(){
    Global.mapModel = this;
    this.getRunes();
    const { options, mapData, routes, extraRoutes, waves, enemyDbRefs, levelId } = this.sourceData;

    this.tileManager = new TileManager(mapData);
    this.runesHelper.checkBannedTiles(this.tileManager);
    
    this.characterLimit = options.characterLimit + this.runesHelper.charNumDdd;
    this.squadNum = this.runesHelper.squadNum;

    //关卡额外描述
    this.initExtraDesc();

    //获取可使用的装置图标
    await this.getTokenCards();
    //获取trap数据
    await this.getTrapDatas();

    this.getBossRushData();

    await this.initEnemyData(enemyDbRefs);

    //获取哪些敌人的spine是可用的
    //获取敌人spine
    await this.getEnemyMeshs();
    //解析敌人路径
    this.routes = this.parseEnemyRoutes(routes);
    this.extraRoutes = this.parseEnemyRoutes(extraRoutes);

    //解析波次数据
    this.parseWaves(waves);
    this.parseExtraWave();

    this.initSPFA();

    Global.gameHandler.afterModelInit();
  }

  private initExtraDesc(){
    switch (this.sourceData.levelCode) {
      case "SS-8":
      case "SS-EX-8":
        this.addExtraDescription({
          text: "为boss添加了每秒扣血的buff，以查看boss二阶段技能和出怪",
          color: "#3633F3"
        })
        break;
    }
    if(this.sourceData.id.includes("act6bossrush")){
      this.addExtraDescription({
        text: "引航者试炼#6的遏制单元4可以在地图中召唤“圆仔”，为方便查看，会默认在地图中显示",
        color: "#3633F3"
      })
    }
  }

  private async getTokenCards(){

    const tokenCards = this.sourceData.predefines?.tokenCards;
    if(tokenCards && Array.isArray(tokenCards)){

      tokenCards.forEach(tokenCard => {
        //障碍物
        if(tokenCard.inst.characterKey === "trap_001_crate"){
          this.tokenCards.push({
            initialCnt: tokenCard.initialCnt,
            hidden: tokenCard.hidden,
            alias: tokenCard.alias,
            characterKey: tokenCard.inst.characterKey,
            level: tokenCard.inst.level,
            mainSkillLvl: tokenCard.mainSkillLvl,
            cost: 5,
            respawntime: 5
          });
        }
      })
      
      const keys = this.tokenCards.map(tokenCard => tokenCard.characterKey);
      const res = await getTokenCards(keys);
      
      const urls = [];
      res.data?.forEach(item => {
        const find = this.tokenCards.find(tokenCard => tokenCard.characterKey === item.name);
        if(find){
          find.url = `${GameConfig.BASE_URL}trap/image/${item.image}.png`;
          urls.push(find.url);
        }
      })

      if(urls.length > 0){
        assetsManager.loadTexture(urls).then((res: THREE.Texture[]) => {
          for(let i = 0; i < this.tokenCards.length; i++){
            this.tokenCards[i].texture = res[i];
          }
        })
      }
    }
    
  }

  private async getTrapDatas(){
    const tokenInsts = this.sourceData.predefines?.tokenInsts;
    this.runesHelper.checkPredefines(tokenInsts);
    const trapKeys:Set<string> = new Set();

    if(tokenInsts && Array.isArray(tokenInsts)){

      tokenInsts.forEach(data => {
        const {alias, direction, hidden, position, inst, mainSkillLvl, overrideSkillBlackboard} = data;
        let key;

        switch (inst.characterKey) {
          //天桩需要从enemyDbRefs获取种类
          case "trap_146_dhdcr":
            const find = this.sourceData.enemyDbRefs.find(ref => {
              return ref.id.includes("enemy_1398_dhdcr")
            })

            key = find.id;
            break;
          default:
            key = inst.characterKey;
            break;

        }

        let skillBlackboard = null;

        //额外数据
        if(overrideSkillBlackboard){
          skillBlackboard = overrideSkillBlackboard.map(item => {
            return {
              key: item.key,
              value: (item.valueStr === null || item.valueStr === undefined)? item.value : item.valueStr
            }
          });
        }

        this.trapDatas.push({
          isTokenCard: false,
          alias,
          key,
          hidden,
          direction: AliasHelper(direction, "predefDirection"),
          position: RowColToVec2(position),
          mainSkillLvl,
          skills: skillBlackboard
        }); 

        trapKeys.add(key);
      })
      
      this.tokenCards.forEach(tokenCard => {
        const trapData = {
          isTokenCard: true,
          alias: tokenCard.alias,
          key: tokenCard.characterKey,
          hidden: tokenCard.hidden,
          direction: "UP",
          position: null,
          mainSkillLvl: tokenCard.mainSkillLvl,
          skills: []
        };
        this.trapDatas.push(trapData);

        tokenCard.trapData = trapData;
        trapKeys.add(tokenCard.characterKey);
      })
    }

    //handler运行时动态部署、地图却没预置的装置key（如act55side翻板）：
    //不补进trapKeys的话资源不会加载，动态部署时clone不到模型
    Global.gameHandler.getExtraTrapKeys().forEach(key => trapKeys.add(key));

    if(trapKeys.size){
      const res = await getTrapsKey(Array.from(trapKeys));

      const { fbx: fbxs, spine: spines, image: images } = res.data;

      if(fbxs){
        assetsManager.loadFbx( fbxs ).then(meshs => {

          this.trapDatas.forEach( trapData => {
            trapData.mesh = meshs[trapData.key];
          })

          //无预置实例可挂的key（extraTrapKeys补进来的）：存裸模板供动态部署克隆
          Object.keys(meshs).forEach(key => {
            this.trapAssetTemplates[key] = this.buildTrapAssetTemplate(key, { mesh: meshs[key] });
          })

        })
      }
      if(spines){
        const skelDatas: { [key: string]: spine.SkeletonData } = {};
        const skelNames = [];
        const atlasNames = [];

        spines.forEach(spine => {
          const { skel, atlas } = spine;
          skelNames.push(`trap/spine/${skel}/${skel}.skel`);
          atlasNames.push(`trap/spine/${atlas}/${atlas}.atlas`);
        })

        assetsManager.loadSpines(skelNames, atlasNames).then( () => {

          const spineManager = assetsManager.spineManager;
          for (let i = 0; i< skelNames.length; i++){
            const key = spines[i].skel;
            const skelName = skelNames[i];
            const atlasName = atlasNames[i];
          
            const atlas = spineManager.get(atlasName);
            const atlasLoader = new spine.AtlasAttachmentLoader(atlas);
            const skeletonJson = new spine.SkeletonBinary(atlasLoader);
            skeletonJson.scale = 0.019;

            const skeletonData = skeletonJson.readSkeletonData(
              spineManager.get(skelName)
            );
            
            skelDatas[key] = skeletonData;
          }

          spines.forEach(spine => {
            const skelData = skelDatas[spine.name];

            this.trapDatas.forEach(trapData => {

              if(trapData.key === spine.name){
                trapData.skeletonData = skelData;
                const idleAnimate = getAnimation(trapData.key, skelData.animations, "Trap_Idle");
                trapData.idleAnimate = idleAnimate;
              }
            })

            //无预置实例可挂的key（extraTrapKeys补进来的）：存裸模板供动态部署克隆
            this.trapAssetTemplates[spine.name] = this.buildTrapAssetTemplate(spine.name, {
              skeletonData: skelData,
              idleAnimate: getAnimation(spine.name, skelData.animations, "Trap_Idle"),
            });

          })

        })

      }
      if(images){
        const textureReq = [];
        images.forEach(texture => {
          textureReq.push(`${GameConfig.BASE_URL}trap/image/${texture.image}.png`)
        })

        const textureMats = {};

        assetsManager.loadTexture(textureReq).then((res:THREE.Texture[]) => {
          res.forEach((texture, index) => {
            const currentImage = images[index];

            const textureMat = new THREE.MeshBasicMaterial({
              map: texture,
              transparent: true
            })
            GC_Add(textureMat);
            textureMats[currentImage.name] = textureMat;

          })

          this.trapDatas.forEach(trapData => {
            trapData.textureMat = textureMats[trapData.key];
          })

          //无预置实例可挂的key（extraTrapKeys补进来的）：存裸模板供动态部署克隆
          Object.keys(textureMats).forEach(key => {
            this.trapAssetTemplates[key] = this.buildTrapAssetTemplate(key, { textureMat: textureMats[key] });
          })
        });

      }
    }

  }

  //动态部署用的裸模板：没有位置/别名，只有key+已加载的资源
  private buildTrapAssetTemplate(key: string, res: Partial<trapData>): trapData{
    return {
      isTokenCard: false, key, alias: null, direction: "UP",
      position: null, mainSkillLvl: 1, skills: [], hidden: false, ...res,
    };
  }

  //动态部署取模板：本关预置实例优先（带真实朝向/技能），否则用extraTrapKeys预加载的裸模板
  public getTrapProto(key: string): trapData | undefined{
    return this.trapDatas.find(data => data.key === key && !data.isTokenCard)
      || this.trapAssetTemplates[key];
  }

  private getBossRushData(){
    this.trapDatas.forEach(trapData => {
      const tile_col_begin = getValue("tile_col_begin", trapData.skills);
      const tile_col_end = getValue("tile_col_end_2", trapData.skills);
      if(typeof(tile_col_begin) === "number" && typeof(tile_col_end) === "number"){
        this.bossRushAreaData.push({
          start: tile_col_begin,
          end: tile_col_end
        })
      }
    })

  }

  private getRunes(){
    //NORMAL是普通  FOUR_STAR突袭  ALL全部生效 SIX_STAR沙盘推演
    let challengeRuneName = "FOUR_STAR";
    let isChallenge = !!this.sourceData.challenge;
    if(this.sourceData.sandTable){
      challengeRuneName = "SIX_STAR";
      isChallenge = true;
    }
    const runesData = [];

    this.sourceData.runes?.forEach( rune => {
      const difficultyMask = AliasHelper(rune.difficultyMask, "difficultyMask") ;

      if(
        ( difficultyMask === "ALL" ) ||
        ( isChallenge && difficultyMask === challengeRuneName ) ||
        ( !isChallenge && difficultyMask === "NORMAL" ) 
      ){
        runesData.push(rune);
      }
      
    })

    //沙盘推演自选tag
    const optionalRunes = this.sourceData.optionalRunes;
    optionalRunes && this.extraRunes?.runesData?.forEach(key => {
      const runes = optionalRunes[key];
      
      runesData.push(...runes);
    })
    
    //全息作战矩阵tag
    const matrixRunes = this.extraRunes?.matrixRunes;
    const runes = this.parseMatrixRunes(matrixRunes);
    this.runesHelper = new RunesHelper([...runesData, ...runes]);

  }

  //解析波次
  private parseWaves(waves: WaveJson[]){
    //waves:大波次(对应关卡检查点) fragments:中波次 actions:小波次
    waves.forEach((wave) => {

      //有时候会有空的wave 例如圣徒boss战
      if(wave.fragments.length === 0) return;
      let currentTime = wave.preDelay;
      
      const innerFragments = this.parseActions(wave.fragments, currentTime, false)
      this.waveDatas.push({
        advancedWaveTag: wave.advancedWaveTag,
        actionDatas: innerFragments.flat()
      });
      //todo postDelay实际上没应用
      currentTime += wave.postDelay;
    });

  }

  private parseActions(fragments: WaveFragmentJson[] | BranchPhaseJson[], currentTime: number, isExtra: boolean): ActionData[][]{

    const innerFragments: ActionData[][] = []

    fragments.forEach((fragment) => {
      const innerActions: ActionData[] = [];

      currentTime += fragment.preDelay;
      let fragmentTime = currentTime;
      let lastTime = currentTime;//action波次的最后一只怪出现时间

      fragment.actions.forEach((action) =>{
        
        action.actionType = AliasHelper(action.actionType, "actionType");
        if(action.actionType === "PLAY_OPERA" && action.key === "move_camera"){
          //落叶逐火CF-9的move_camera的action的count是0 莫名其妙
          action.count = 1;
        }
        for(let i=0; i<action.count; i++){
          //检查敌人分组
          
          const check = this.runesHelper.checkEnemyGroup(action.hiddenGroup);
          if(!check) return;

          let startTime = currentTime + action.preDelay + action.interval*i;
          lastTime = Math.max(lastTime, startTime);
          

          //"actionType": "DISPLAY_ENEMY_INFO"这个显示敌人信息的action
          //虽然不会加入波次里面，但是该算的preDelay还是要算的
          let actionKey;
          switch (action.actionType) {
            case "SPAWN":
              actionKey = this.runesHelper.checkEnemyChange( action.key );
              break;
            case "ACTIVATE_PREDEFINED": //激活装置
            case "TRIGGER_PREDEFINED": //激活实体技能（装置等）
              actionKey = action.key;
              break;
            case "PLAY_OPERA":              //移动相机
              if(action.key === "move_camera"){
                actionKey = action.key;
              }
              break;
          }
          
          if(actionKey){

            if(action.key === "enemy_1334_ristar" || action.key === "enemy_10072_mpprhd"){
              action.dontBlockWave = true;
            }

            let eAction: ActionData = {
              actionType: action.actionType as string,
              key: actionKey,
              routeIndex : action.routeIndex,
              startTime,
              fragmentTime,
              dontBlockWave: action.dontBlockWave,
              blockFragment: action.blockFragment,
              hiddenGroup: action.hiddenGroup
            }

            this.actionDataBindEnemyAndTrap(eAction, isExtra);

            innerActions.push(eAction);
          }
        } 
      })

      currentTime = lastTime;

      Global.gameHandler.checkActionDatas(innerActions);  //排序之前调用，有些解析需要按照顺序

      innerActions.sort((a, b)=>{
        return a.startTime - b.startTime;
      })

      innerFragments.push(innerActions);
    })

    return innerFragments;
  }

  //解析敌人路径
  private parseEnemyRoutes(source: RouteJson[]): EnemyRoute[]{
    let routeIndex = 0;
    const routes: EnemyRoute[] = [];
    Array.isArray(source) && source.forEach( (sourceRoute) =>{
      if(!sourceRoute){
        //sourceRoute是null
        routeIndex++;
        return;
      }
      if(!Array.isArray(sourceRoute.checkpoints)){
        sourceRoute.checkpoints = [];
      }
      //某些敌人(例如提示)没有路径route，所以会出现null，做下兼容处理
      //E_NUM不算进敌人路径内，例如"actionType": "DISPLAY_ENEMY_INFO"这个显示敌人信息的action
      if(sourceRoute && sourceRoute.motionMode !== "E_NUM") {
        let isAirborne = false;
        const startPosition = RowColToVec2(sourceRoute.startPosition);
        const findStartTile = Global.tileManager.startTiles.find(tile => {
          return tile.position.x === startPosition.x &&
            tile.position.y === startPosition.y
        })
        if(!findStartTile) isAirborne = true;

        const route: EnemyRoute = {
          index: routeIndex,
          allowDiagonalMove: sourceRoute.allowDiagonalMove,  //是否允许斜角路径
          visitEveryTileCenter: sourceRoute.visitEveryTileCenter,
          visitEveryNodeCenter: sourceRoute.visitEveryNodeCenter,
          visitEveryNodeStably: !sourceRoute.checkpoints || sourceRoute.checkpoints.length === 0,
          startPosition,
          endPosition: RowColToVec2(sourceRoute.endPosition),
          isAirborne,
          motionMode: AliasHelper(sourceRoute.motionMode, "motionMode"),
          spawnOffset: sourceRoute.spawnOffset,
          spawnRandomRange: sourceRoute.spawnRandomRange,
          checkpoints: []
        }

        sourceRoute.checkpoints.forEach((cp) => {
          const checkpoint: CheckPoint = {
            type: AliasHelper(cp.type, "checkPointType"),
            position: RowColToVec2(cp.position),
            time: cp.time,
            reachOffset: cp.reachOffset,
            randomizeReachOffset: cp.randomizeReachOffset
          }
          route.checkpoints.push(checkpoint);
        })

        let endPosition = RowColToVec2(sourceRoute.endPosition);
        //将结束点作为最终检查点放入检查点数组里面
        route.checkpoints.push({
          type: "MOVE",
          position: endPosition,
          time: 0,
          reachOffset:{x:0, y:0},
          randomizeReachOffset: false
        })

        routes.push(route);
      }
      routeIndex ++;
    })

    return routes;
  }

  //覆盖数据
  private overwriteData(rawData: EnemyData, overwrittenData: OverwrittenDataJson){
    Object.keys(rawData).forEach(key => {
      if(key === "name" || key === "description") return;
      const overwrite = overwrittenData[key as keyof OverwrittenDataJson] as { m_defined?: boolean; m_value?: unknown };
      if(overwrite?.m_defined){
        (rawData as Record<string, unknown>)[key] = overwrite.m_value;
      }
    })

    //覆盖属性
    if(overwrittenData.attributes) {
      Object.keys(overwrittenData.attributes).forEach(key => {
        const attr = overwrittenData.attributes[key as keyof typeof overwrittenData.attributes] as { m_defined?: boolean; m_value?: unknown };
        if(attr?.m_defined){
          (rawData.attributes as unknown as Record<string, unknown>)[key] = attr.m_value;
        }
      })
    }

    //覆盖天赋
    overwrittenData.talentBlackboard?.forEach(talent => {
      const {key , value, valueStr} = talent;
      const find = rawData.talentBlackboard?.find(t => t.key === key);
      if(find){
        if(valueStr === null){
          find.value = value;
        }else{
          find.valueStr = valueStr;
        }
      }else{
        if(!rawData.talentBlackboard) rawData.talentBlackboard = [];
        rawData.talentBlackboard.push({...talent});
      }
    })

    //覆盖技能
    overwrittenData.skills?.forEach(skill => {
      const index = rawData.skills?.findIndex(findSkill => findSkill.prefabKey === skill.prefabKey) ?? -1;
      if(index > -1){
        rawData.skills[index] = skill;
      }
    })

    //覆盖SP数据（数据库level数据无此字段，不会被上面的通用循环处理；关卡JSON中也无m_defined包装）
    if(overwrittenData.spData){
      rawData.spData = overwrittenData.spData;
    }
  }

  /**
   * 初始化敌人数据
   * @param {*} enemyDatas 数据库中的敌人数据
   * @param {*} enemyDbRefs 地图JSON中的敌人引用
   */
  private async initEnemyData(enemyDbRefs: EnemyRef[]){

    //波次中会出现的敌人对应的enemyDbRef数组
    //使用Set防止重复
    const enemies: EnemyRef[] = [];
    //波次中会出现的魔改后的额外敌人
    const extraEnemies: EnemyRef[] = [];
    enemyDbRefs.forEach((enemyRef: EnemyRef) => {
      const prefabKey = enemyRef.overwrittenData?.prefabKey as { m_defined: boolean; m_value: string } | undefined;
      let toAdd: EnemyRef = enemyRef;
      if(prefabKey?.m_defined){

        toAdd = enemyDbRefs.find(ref => ref.id === prefabKey.m_value) ?? enemyRef;
        extraEnemies.push(enemyRef);

        //没有添加关卡魔改过的怪物的原数据引用的情况，就手动加个引用
        if(!toAdd){
          toAdd = {
            id: prefabKey.m_value,
            level: enemyRef.level,
            overwrittenData: null,
            useDb: false
          }
        }
      }

      const findIndex = enemies.findIndex(enemyRef => enemyRef.id === toAdd.id);
      if(findIndex === -1) enemies.push(toAdd)

    })

    const enemyRefReq = Array.from(enemies);


    const res: { data: { EnemyDatas: EnemyData[] } } = await getEnemiesData( enemyRefReq );
    const enemyDatas: EnemyData[] = res.data.EnemyDatas;

    enemies.forEach((enemyDbRef: EnemyRef) => {
      let enemyData = enemyDatas.find(enemyData => enemyData.key === enemyDbRef.id);

      if(!enemyData ) return;

      const overwrittenData = enemyDbRef.overwrittenData;

      if(overwrittenData){

        if(!enemyData) {
          enemyData = {} as EnemyData;
          this.enemyDatas.push(enemyData);
        }

        this.overwriteData(enemyData, overwrittenData);
      }

      enemyData.waveKey = enemyData.key;
      enemyData.icon = GameConfig.BASE_URL + "enemy_icon/" + enemyData.key + ".png";

      enemyData.count = 0;

    })


    //关卡魔改后的敌人
    extraEnemies.forEach((enemyDbRef: EnemyRef) => {

      const overwrittenData = enemyDbRef?.overwrittenData;
      const extraKey = (overwrittenData?.prefabKey as { m_defined: boolean; m_value: string })?.m_value;

      const baseEnemy: EnemyData = enemyDatas.find(e => e.key === extraKey);
      const extraEnemy = { ...baseEnemy };
      const { attributes, talentBlackboard } = baseEnemy;

      //深拷贝
      extraEnemy.attributes = {...attributes};

      if(talentBlackboard){
        extraEnemy.talentBlackboard = [...talentBlackboard];
        talentBlackboard.forEach((talent, index) => {
          extraEnemy.talentBlackboard[index] = {...talent};
        })
      }

      extraEnemy.waveKey = enemyDbRef.id;

      //深拷贝技能：overwriteData按prefabKey直接写skills[i]，浅拷贝会让所有克隆体
      //共用基础怪的skills数组，后处理的克隆体（如_end）会把先处理的（如_a）技能覆盖掉
      //——act56side ex01所有巫师都用上_end的skill就是这个原因
      if(baseEnemy.skills){
        extraEnemy.skills = baseEnemy.skills.map((skill: any) => ({...skill}));
      }

      this.overwriteData(extraEnemy, overwrittenData);

      enemyDatas.push(extraEnemy);

    })

    enemyDatas.forEach(enemyData => {
      enemyData.attrChanges = [];
      enemyData.baseAttributes ={ ...enemyData.attributes };
      enemyData.motion = AliasHelper(enemyData.motion, "motionMode");
      enemyData.levelType = AliasHelper(enemyData.levelType, "levelType");
      enemyData.applyWay = AliasHelper(enemyData.applyWay, "applyWay");
      this.runesHelper.checkTalentChanges(enemyData);
      this.runesHelper.checkSkillChanges(enemyData);
      this.runesHelper.checkEnemyAttribute(enemyData);

      enemyData.talents = parseTalent(enemyData);
      enemyData.skills = parseSkill(enemyData);

      enemyData.immunes = [];
      //异常抗性
      Object.keys(immuneTable).forEach(immuneKey => {
        if(enemyData.attributes[immuneKey]){
          enemyData.immunes.push(immuneKey);
        }
      })
    })

    this.enemyDatas = enemyDatas;
  }

  public getEnemyData(key: string): EnemyData{
    //优先按waveKey查：关卡魔改克隆体（useDb:false+prefabKey指向基础怪）的key仍是基础怪id，
    //waveKey才是克隆体id——召唤黑板等处引用的是克隆体id，按key查必空（act56side ex01召唤崩溃的根因）；
    //普通怪两者恒相等，waveKey查不到再按key兜底，原行为不变
    return this.enemyDatas.find(data => data.waveKey === key) ??
      this.enemyDatas.find(data => data.key === key);
  }

  /**获取敌人资源对应的mesh key，将矢量突破boss的id变为可用id，例如8010_mcnist_3改为8010_mcnist */
  private getEnemyMeshKey(data: EnemyData): string {
    let name = data.key.replace("enemy_", "");
    if(data.levelType === "BOSS"){
      name = name.replace(/^(8\d{3}_[a-zA-Z]*)_\d$/, '$1');
    }
    //配置内的敌人同样去数字尾缀，共用基础形态的spine目录，例如1602_blksnk2改为1602_blksnk
    if(sharedSkelEnemies.has(data.key)){
      name = name.replace(/_?\d+$/, "");
    }
    return name;
  }

  private async getEnemyMeshUrls(){
    const sNames = this.enemyDatas.map(data => this.getEnemyMeshKey(data));
    const res = await getMeshsKey(sNames);
    return res.data;
  }

  private async getEnemyMeshs(){
    const meshUrls = await this.getEnemyMeshUrls();

    const urls = [];
    const skelNames = [];
    const atlasNames = [];

    const fbxs = Object.values(meshUrls.fbx);

    if(fbxs){
      assetsManager.loadFbx( fbxs ).then(meshs => {

        this.enemyDatas.forEach(data => {
          const mesh = meshs[data.key.replace("enemy_", "")];
          if(mesh){
            data.fbxMesh = mesh;
          }
        })
      })
    }
    
    Object.keys(meshUrls.spine).forEach(key => {
      const val = meshUrls.spine[key];
      const { skel, atlas } = val;

      const skelUrl = `spine/${key}/${skel}`;
      const atlasUrl = `spine/${key}/${atlas}`;
      urls.push({
        key, skelUrl, atlasUrl
      })
      skelNames.push(skelUrl);
      atlasNames.push(atlasUrl);
    })

    //设置敌人spine
    await assetsManager.loadSpines(skelNames, atlasNames);
    const spineManager = assetsManager.spineManager;
    this.enemyDatas.forEach(data => {
      const {key} = data;
      const find = urls.find(url => url.key === this.getEnemyMeshKey(data));
      if(find){
        const {atlasUrl, skelUrl} = find;
        //使用AssetManager中的name.atlas和name.png加载纹理图集。
        //传递给TextureAtlas的函数用于解析相对路径。
        const atlas = spineManager.get(atlasUrl);

        //创建一个AtlasAttachmentLoader，用于解析区域、网格、边界框和路径附件
        const atlasLoader = new spine.AtlasAttachmentLoader(atlas);
        //创建一个SkeletonJson实例来解析文件
        const skeletonJson = new spine.SkeletonBinary(atlasLoader);
        //设置在解析过程中应用的比例，解析文件，并创建新的骨架。
        skeletonJson.scale = 0.019;
        const skeletonData = skeletonJson.readSkeletonData(
          spineManager.get(skelUrl)
        );

        const moveAnimate = getAnimation(key, skeletonData.animations, "Move");
        const idleAnimate = getAnimation(key, skeletonData.animations, "Idle");

        data.skeletonData = skeletonData;

        //todo 也许自己控制skinName比较好？
        // 检测可用的 skin 列表，优先选择非 default 的 skin
        const skins = skeletonData.skins;
        if(skins && skins.length > 1){
          // 查找第一个非 default 的 skin
          const nonDefaultSkin = skins.find((s: any) => s.name !== "default");
          if(nonDefaultSkin){
            data.skinName = nonDefaultSkin.name;
          }
        }

        data.moveAnimate = moveAnimate;
        data.idleAnimate = idleAnimate;
        data.animations = data.skeletonData.animations.map( animation => {
          return {
            duration: animation.duration,
            name: animation.name
          }
        });
      }
    })


  }

  private parseExtraWave(){

    const branches = this.sourceData.branches;
    if(!branches) return;
    
    this.trapDatas.forEach(trapData => {
      const actionIndex = trapData.skills?.find(item => item.key === "action_index")?.value;
      let branchId = trapData.skills?.find(item => item.key === "branch_id")?.value;
      
      if(actionIndex!== undefined && !branchId){
        switch (trapData.key) {
          //压力舒缓帮手
          case "trap_253_boxnma":
          case "trap_254_boxmac":
            branchId = "boxnma_route"
            break;
        }
      }

      if(branchId){
        const brancheData = branches[branchId]?.phases;
        if(!brancheData) return;
        
        trapData.extraWaveKey = branchId + (actionIndex? actionIndex : "");

        if(actionIndex !== null && actionIndex !== undefined){
          const findAction = brancheData[0]?.actions[actionIndex];
          
          //只有单个action
          this.parseExtraActions(trapData.extraWaveKey, [
            {
              preDelay: 0,
              actions: [findAction]
            }
          ]);
        }else{
          this.parseExtraActions(trapData.extraWaveKey, brancheData);
          
        }

      }
    })
    
    Global.gameHandler.parseExtraWave(branches);

    if(this.extraWaves.length === 0){
      Object.keys(branches).forEach(key => {
        const branche = branches[key]?.phases;
        this.parseExtraActions(key, branche)
      })
    }

    Global.gameHandler.afterParseExtraWave(this.extraWaves);

  }

  public parseExtraActions(key: string, data){
    const actionDatas = this.parseActions(data, 0, true);
    
    this.extraWaves.push({
      key,
      actionDatas,
    });
  }

  private actionDataBindEnemyAndTrap(action: ActionData, isExtra: boolean){
    const routes = isExtra? this.extraRoutes : this.routes;
    const findRoute: EnemyRoute = routes.find( route => route.index === action.routeIndex );
    let findEnemyData: EnemyData;
    let findTrap: trapData;
    switch (action.actionType) {
      case "SPAWN":
        findEnemyData = this.enemyDatas.find(e => e.waveKey === action.key);
        break;
    
      case "ACTIVATE_PREDEFINED":
        findTrap = this.trapDatas.find(data => data.alias === action.key);
        break;

      case "TRIGGER_PREDEFINED":
        const regex = /^([^:]+):/;
        const match = action.key.match(regex);
        const isInstance = action.key.includes("#");

        if(match) findTrap = this.trapDatas.find(data => {
          const key = isInstance? data.alias : data.key;
          return key === match[1];
        });
        break;
    }
    

    if(findRoute) action.route = findRoute;
    if(findEnemyData) {
      action.enemyData = findEnemyData
      if(!isExtra) findEnemyData.count ++;
    }else if(findTrap){
      //wave中的trap是指名道姓的实体
      action.trapData = findTrap;
    }
  }

  private initSPFA(){
    const extraBlocks = [];
    this.waveDatas.forEach(wave => {
      wave.actionDatas.forEach(action => {
        if(action.key === "enemy_1334_ristar"){
          extraBlocks.push(action.route.startPosition);
        }
      })
    });
    this.SPFA = new SPFA(
      [...this.routes, ...this.extraRoutes], 
      extraBlocks, 
      this.sourceData.mapData.blockEdges
    );
  }

  //解析全息作战矩阵数据
  public parseCombatMatrix(){

    this.hiddenGroups = [];
    this.sourceData.waves.forEach(wave => {
      wave.fragments?.forEach(fragment => {
        fragment.actions?.forEach(action => {
            const actionType = AliasHelper(action.actionType, "actionType");
            if(actionType === "SPAWN" && action.hiddenGroup){
              const find = this.hiddenGroups.find(hiddenGroup => hiddenGroup.key === action.hiddenGroup);
              //waveKey优先、key兜底（同getEnemyData）：隐藏分组里放克隆体id时按key查会把undefined推进enemies
              const enemy = this.getEnemyData(action.key);
              if(find){
                find.enemies.push(enemy);
              }else{
                this.hiddenGroups.push({
                  key: action.hiddenGroup,
                  group: null,
                  runes: [{
                    "key": "level_hidden_group_enable",
                    "group": null,
                    "type": null,
                    "score": null,
                    "blackboard": [
                      {
                        "key": "key",
                        "value": 0.0,
                        "valueStr": action.hiddenGroup
                      }
                    ]
                  }],
                  desc: "",
                  enemies: [ enemy ]
                });
              }

            }
            
          
        });
      });
    })

    this.hiddenGroups.forEach(group => {
      const enemies = {};
      group.enemies.forEach(enemy => {
        if(!enemies[enemy.key]){
          enemies[enemy.key] = {
            name: enemy.name,
            count: 1
          };
        }else{
          enemies[enemy.key].count ++;
        }
      })

      delete group.enemies;
      Object.values(enemies).forEach((enemy: { name: string; count: number }) => {
        group.desc += `额外出现${enemy.count}个${enemy.name} `
      });


    })

    console.log("全息作战矩阵符文参考",this.hiddenGroups)
  }


  public parseMatrixRunes(matrixRunes){
    if(!matrixRunes) return [];

    return matrixRunes.map(rune => {
      return {
        "difficultyMask": "ALL",
        "key": rune.key,
        "professionMask": 1023,
        "buildableMask": "ALL",
        "blackboard": rune.blackboard
      }
    })

  }

  public addExtraDescription(desc: Description){
    this.extraDescription.push(desc);
  }

}

export default MapModel;