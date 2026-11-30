<#outputformat "plainText">
<#assign requiredActionsText><#if requiredActions??><#list requiredActions><#items as reqActionItem>${msg("requiredAction.${reqActionItem}")}<#sep>, </#sep></#items></#list></#if></#assign>
</#outputformat>
<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("yodaActionsTitle")}</@layout.title>
<@layout.p>${msg("yodaActionsIntro", realmName)}</@layout.p>
<@layout.p><strong>${requiredActionsText}</strong></@layout.p>
<@layout.button href=link label=msg("yodaActionsButton")/>
<@layout.muted>${msg("yodaLinkExpires", linkExpirationFormatter(linkExpiration))} ${msg("yodaActionsIgnore")}</@layout.muted>
</@layout.emailLayout>
