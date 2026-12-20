import * as z from 'zod';

const text=(max:number)=>z.string().trim().max(max).refine(value=>!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value));
export const brandSettingsInput=z.strictObject({
  name:text(32).refine(value=>value.length>0&&!/[\r\n\t]/.test(value)),
  homeTitle:text(60).refine(value=>value.length>0&&!/[\r\n\t]/.test(value)),
  homeIntro:text(600),
  footer:text(800),
  terms:text(8000),
  privacy:text(8000),
});
export type BrandSettings=z.infer<typeof brandSettingsInput>;
export type BrandDisplay=Omit<BrandSettings,'terms'|'privacy'>&{
  version:number;logoUrl:string|null;hasTerms:boolean;hasPrivacy:boolean;
};
export const brandDefaults:BrandSettings={
  name:'OpenToken',homeTitle:'大模型广场',
  homeIntro:'比较模型能力与标准价格。登录后可查看分组报价并获取调用示例。',
  footer:'',terms:'',privacy:'',
};
export const brandDisplayDefaults:BrandDisplay={
  name:brandDefaults.name,homeTitle:brandDefaults.homeTitle,homeIntro:brandDefaults.homeIntro,
  footer:'',version:0,logoUrl:null,hasTerms:false,hasPrivacy:false,
};
