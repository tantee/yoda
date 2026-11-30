<#import "template.ftl" as layout>
<#-- Information (base info.ftl): signed out, account updated, a link to follow. The same choices as base. -->
<@layout.registrationLayout displayMessage=false icon=(requiredActions??)?then("info", "success"); section>
    <#if section = "header">
        <#if messageHeader??>
            ${kcSanitize(msg("${messageHeader}"))?no_esc}
        <#else>
            ${message.summary}
        </#if>
    <#elseif section = "form">
    <div id="kc-info-message">
        <#if messageHeader?? || requiredActions??><p class="yoda-lead">${message.summary}<#if requiredActions??><#list requiredActions>: <b><#items as reqActionItem>${kcSanitize(msg("requiredAction.${reqActionItem}"))?no_esc}<#sep>, </#items></b></#list></#if></p></#if>
        <#if !skipLink??>
            <div id="kc-form-buttons" class="yoda-stack">
                <#if pageRedirectUri?has_content>
                    <a class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}" href="${pageRedirectUri}">${msg("backToApplication")}</a>
                <#elseif actionUri?has_content>
                    <a class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}" href="${actionUri}">${msg("proceedWithAction")}</a>
                <#elseif (client.baseUrl)?has_content>
                    <a class="${properties.kcButtonClass!} ${properties.kcButtonPrimaryClass!} ${properties.kcButtonBlockClass!}" href="${client.baseUrl}">${msg("backToApplication")}</a>
                </#if>
            </div>
        </#if>
    </div>
    </#if>
</@layout.registrationLayout>
