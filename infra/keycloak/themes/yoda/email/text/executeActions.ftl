<#ftl output_format="plainText">
<#assign requiredActionsText><#if requiredActions??><#list requiredActions><#items as reqActionItem>${msg("requiredAction.${reqActionItem}")}<#sep>, </#items></#list></#if></#assign>
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("yodaActionsTitle")}

${msg("yodaActionsIntro", realmName)}
${requiredActionsText}

${link}

${msg("yodaLinkExpires", linkExpirationFormatter(linkExpiration))} ${msg("yodaActionsIgnore")}
</@layout.textLayout>
