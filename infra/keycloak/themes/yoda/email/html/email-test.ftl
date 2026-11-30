<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("yodaTestTitle")}</@layout.title>
<@layout.p>${msg("yodaTestBody", realmName)}</@layout.p>
</@layout.emailLayout>
