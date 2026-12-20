'use client';

import {createContext,useContext,type ReactNode} from 'react';
import {brandDisplayDefaults,type BrandDisplay} from '@/lib/site-brand';

const SiteBrandContext=createContext(brandDisplayDefaults);

export function SiteBrandProvider({brand,children}:{brand:BrandDisplay;children:ReactNode}){
  return <SiteBrandContext.Provider value={brand}>{children}</SiteBrandContext.Provider>;
}

export function useSiteBrand(){
  return useContext(SiteBrandContext);
}

export function SiteBrandLink(){
  const {name,logoUrl}=useSiteBrand();
  return <a className="brand site-brand" href="/" aria-label={name+' 大模型广场'} title={name}>
    {logoUrl&&<img src={logoUrl} width={36} height={32} alt=""/>}<span><bdi>{name}</bdi></span>
  </a>;
}

export function SiteFooter({brand}:{brand:BrandDisplay}){
  if(!brand.footer&&!brand.hasTerms&&!brand.hasPrivacy)return null;
  return <footer className="site-footer">
    {brand.footer&&<p>{brand.footer}</p>}
    {(brand.hasTerms||brand.hasPrivacy)&&<nav aria-label="站点政策">
      {brand.hasTerms&&<a href="/terms">用户协议</a>}
      {brand.hasPrivacy&&<a href="/privacy">隐私政策</a>}
    </nav>}
  </footer>;
}
